import {
    type Middleware,
    type UnknownAction,
    combineReducers,
    createAction,
} from '@reduxjs/toolkit';

import { type AnalyticsSharedEvents, events } from '@suite-common/analytics';
import { type DeviceReducerState, deviceInitialState } from '@suite-common/device';
import {
    type ComposedStakingStep,
    STAKING_SIGNING_ERROR_CODES,
    StakingAdapterError,
    type StakingFeeLevelLabel,
    type StakingProductAdapter,
} from '@suite-common/earn-staking-common';
import {
    mockComposedStakingStep,
    mockSignedStakingStep,
    mockStakingErrorFeeLevel,
    mockStakingFeeLevels,
    mockStakingProductAdapter,
    mockStakingProductDescriptor,
} from '@suite-common/earn-staking-common/mocks';
import type { TrezorDevice } from '@suite-common/suite-types';
import { mockSuiteDevice } from '@suite-common/suite-types/mocks';
import { createTestCompositionRoot } from '@suite-common/test-utils';
import {
    type WalletSettingsState,
    initialWalletSettingsState,
    transactionsInitialState,
} from '@suite-common/wallet-core';
import { type Account, AddressDisplayOptions } from '@suite-common/wallet-types';
import { mockWalletAccount } from '@suite-common/wallet-types/mocks';
import { mockAnalytics } from '@trezor/analytics-uploader/mocks';
import { mock } from '@trezor/dependency-injection';
import { asNetworkSymbol } from '@trezor/network-module-types';

import {
    type SignStakingStepThunkDeps,
    type SignStakingStepThunkState,
    signStakingStepThunk,
} from './signStakingStepThunk';
import {
    mockStakingDeviceAccess,
    mockStakingDeviceAccessRun,
    mockStakingProductRepository,
    mockStakingQueryClient,
    mockStakingServices,
    mockStakingSession,
    mockStakingState,
} from '../../mocks';
import type { StakingDeviceAccess } from '../createStakingDeviceAccess';
import { stakingActions, stakingReducer } from '../state/stakingReducer';
import { selectStakingSession } from '../state/stakingSessionSelectors';

const attemptId = 'attempt-1';
const eth = mockStakingProductDescriptor();
const account = mockWalletAccount({ symbol: asNetworkSymbol('eth') });
const session = mockStakingSession({ accountKey: account.key });
const { key: sessionKey } = session;
const stake = { sessionKey, stepId: 'stake' };
const composed = mockComposedStakingStep();
const signed = mockSignedStakingStep();
const selectedDevice = mockSuiteDevice({
    path: '1',
    instance: 1,
    state: { staticSessionId: account.deviceState },
});
const otherWalletDevice = mockSuiteDevice({
    path: '1',
    instance: 2,
    state: { staticSessionId: 'other-wallet@device_id:1' },
});
// What changes while a signing waits for the device slot on mobile.
const accountsChanged = createAction<Account[]>('test/accountsChanged');
const deviceChanged = createAction<TrezorDevice | undefined>('test/deviceChanged');
const addressDisplayChanged = createAction<WalletSettingsState['addressDisplayType']>(
    'test/addressDisplayChanged',
);
const cancelledPayload = {
    type: events.transactionCancelEvent.name,
    payload: { txType: 'stake', networkSymbol: 'eth', stage: 'signing' },
};

type InitStoreParams = {
    signStep?: StakingProductAdapter['signStep'];
    deviceAccess?: StakingDeviceAccess;
    composedStep?: ComposedStakingStep | null;
    middleware?: Middleware[];
    device?: TrezorDevice | null;
    addressDisplayType?: WalletSettingsState['addressDisplayType'];
};

const initStore = ({
    signStep = mock(() => Promise.resolve(signed)),
    deviceAccess = mockStakingDeviceAccess(),
    composedStep = composed,
    middleware = [],
    device = selectedDevice,
    addressDisplayType = AddressDisplayOptions.CHUNKED,
}: InitStoreParams = {}) => {
    const adapter = mockStakingProductAdapter({ descriptor: eth, signStep });
    const analytics = mockAnalytics<AnalyticsSharedEvents>();
    const started = mockStakingState({ descriptors: [eth], sessions: [session] });
    const deviceState: DeviceReducerState = {
        ...deviceInitialState,
        selectedDevice: device ?? undefined,
    };
    const settings: WalletSettingsState = { ...initialWalletSettingsState, addressDisplayType };
    const root = createTestCompositionRoot<SignStakingStepThunkDeps, SignStakingStepThunkState>({
        services: () => ({
            staking: mockStakingServices({
                stakingProductRepository: mockStakingProductRepository({
                    get: mock(() => adapter),
                }),
                deviceAccess,
            }),
            analytics,
            queryClient: mockStakingQueryClient(),
        }),
        middleware,
        reducer: {
            earn: combineReducers({ staking: stakingReducer }),
            wallet: combineReducers({
                accounts: (state = [account], action: UnknownAction) =>
                    accountsChanged.match(action) ? action.payload : state,
                transactions: (state = transactionsInitialState) => state,
                settings: (state = settings, action: UnknownAction) =>
                    addressDisplayChanged.match(action)
                        ? { ...state, addressDisplayType: action.payload }
                        : state,
            }),
            device: (state = deviceState, action: UnknownAction) =>
                deviceChanged.match(action) ? { ...state, selectedDevice: action.payload } : state,
        },
        preloadedState: {
            earn: {
                staking:
                    composedStep === null
                        ? started
                        : stakingReducer(
                              started,
                              stakingActions.stepComposed({
                                  ...stake,
                                  attemptId,
                                  composed: composedStep,
                              }),
                          ),
            },
        },
    });

    return { store: root.services.store, adapter, analytics };
};

type Store = ReturnType<typeof initStore>['store'];

const getStep = (store: Store) => selectStakingSession(store.getState(), sessionKey)?.steps[0];

const cancelCurrentAttempt = (store: Store | null) => {
    const step = store === null ? undefined : getStep(store);

    if (store !== null && step?.status === 'signing') {
        store.dispatch(stakingActions.stepCancelled({ ...stake, attemptId: step.attemptId }));
    }
};

const sign = (store: Store, feeLevel: StakingFeeLevelLabel = 'normal') =>
    store.dispatch(signStakingStepThunk({ sessionKey, feeLevel }));

describe('signStakingStepThunk', () => {
    beforeEach(() => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('signs the composed step inside the device access and stores the signature', async () => {
        const { store, adapter, analytics } = initStore();
        const result = await sign(store);

        expect(signStakingStepThunk.fulfilled.match(result)).toBe(true);
        expect(result.payload).toBe(signed);
        expect(store.getState().earn.staking.sessions[sessionKey]?.id).toBe(session.id);
        expect(getStep(store)).toMatchObject({
            status: 'signed',
            feeLevel: 'normal',
            signingStartedAt: expect.any(Number),
            expiresAt: null,
            signed,
            error: null,
        });
        expect(adapter.signStep).toHaveBeenCalledWith({
            account,
            plan: session.plan,
            step: session.plan.steps[0],
            transactions: [],
            productInfo: null,
            composedStep: composed,
            feeLevel: 'normal',
            device: {
                path: '1',
                instance: 1,
                state: { staticSessionId: account.deviceState },
                useEmptyPassphrase: true,
            },
            chunkify: true,
            reportDetails: expect.any(Function),
        });
        expect(analytics.report).not.toHaveBeenCalled();
    });

    it('shows the details the kit reports before the device prompt, while it signs', async () => {
        let store: Store | null = null;
        let detailsWhileSigning: unknown = null;
        const started = initStore({
            signStep: mock<StakingProductAdapter['signStep']>(({ reportDetails }) => {
                reportDetails({ kind: 'ethereum', nonce: '12' });
                detailsWhileSigning = store === null ? null : getStep(store);

                return Promise.resolve(signed);
            }),
        });

        store = started.store;
        await sign(store);

        expect(detailsWhileSigning).toMatchObject({
            status: 'signing',
            details: { kind: 'ethereum', nonce: '12' },
        });
        expect(getStep(store)).toMatchObject({
            status: 'signed',
            details: { kind: 'ethereum', nonce: '12' },
        });
    });

    it('ignores signing details that do not fit the contract', async () => {
        let store: Store | null = null;
        let detailsWhileSigning: unknown;
        const started = initStore({
            signStep: mock<StakingProductAdapter['signStep']>(({ reportDetails }) => {
                reportDetails({ kind: 'ethereum', nonce: '0x0c' });
                detailsWhileSigning = store === null ? undefined : getStep(store);

                return Promise.resolve(signed);
            }),
        });

        store = started.store;
        await sign(store);

        expect(detailsWhileSigning).toMatchObject({ status: 'signing', details: null });
    });

    it('refuses to sign a session other than the one it was given', async () => {
        const { store, adapter } = initStore();

        const result = await store.dispatch(
            signStakingStepThunk({ sessionKey, feeLevel: 'normal', sessionId: 'session-old' }),
        );

        expect(result.payload).toBe('session-replaced');
        expect(adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(store)?.status).toBe('composed');
    });

    it('passes chunkify from the address display setting', async () => {
        const { store, adapter } = initStore({
            addressDisplayType: AddressDisplayOptions.ORIGINAL,
        });

        await sign(store);

        expect(adapter.signStep).toHaveBeenCalledWith(expect.objectContaining({ chunkify: false }));
    });

    it.each([
        { name: 'no device is selected', device: null },
        {
            name: 'the selected device is not acquired',
            device: mockSuiteDevice({ type: 'unacquired' }),
        },
    ])('rejects before the step changes when $name', async ({ device }) => {
        const { store, adapter } = initStore({ device });
        const result = await sign(store);

        expect(result.payload).toBe('device-not-selected');
        expect(adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(store)?.status).toBe('composed');
    });

    it.each([
        { name: 'holds another wallet', device: otherWalletDevice },
        { name: 'has no session', device: mockSuiteDevice({ path: '1', state: undefined }) },
    ])('rejects before the step changes when the selected device $name', async ({ device }) => {
        const { store, adapter } = initStore({ device });
        const result = await sign(store);

        expect(result.payload).toBe('device-mismatch');
        expect(adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(store)?.status).toBe('composed');
    });

    it('fails the signing when another wallet is selected once the slot opens', async () => {
        let store: Store | null = null;
        const deviceAccess = mockStakingDeviceAccess({
            run: mockStakingDeviceAccessRun((_attemptId, callback) => {
                store?.dispatch(deviceChanged(otherWalletDevice));

                return callback();
            }),
        });
        const started = initStore({ deviceAccess });

        store = started.store;

        const result = await sign(store);

        expect(result.payload).toBe('adapter-failed');
        expect(started.adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(store)).toMatchObject({
            status: 'composed',
            error: { kind: 'sign-failed', code: 'signing-device-mismatch' },
        });
    });

    it('signs with the account, device and chunkify as they are when the slot opens', async () => {
        const syncedAccount = mockWalletAccount({
            symbol: asNetworkSymbol('eth'),
            balance: '2000000000000000000',
        });
        // The same wallet, reconnected on another path.
        const reacquiredDevice = mockSuiteDevice({
            path: '2',
            instance: 1,
            state: { staticSessionId: account.deviceState },
        });
        let store: Store | null = null;
        const deviceAccess = mockStakingDeviceAccess({
            run: mockStakingDeviceAccessRun((_attemptId, callback) => {
                store?.dispatch(accountsChanged([syncedAccount]));
                store?.dispatch(deviceChanged(reacquiredDevice));
                store?.dispatch(addressDisplayChanged(AddressDisplayOptions.ORIGINAL));

                return callback();
            }),
        });
        const started = initStore({ deviceAccess });

        store = started.store;

        await sign(store);

        expect(started.adapter.signStep).toHaveBeenCalledWith(
            expect.objectContaining({
                account: syncedAccount,
                device: expect.objectContaining({ path: '2' }),
                chunkify: false,
            }),
        );
    });

    it.each([
        { name: 'the device', change: () => deviceChanged(undefined) },
        { name: 'the account', change: () => accountsChanged([]) },
    ])('cancels when $name is gone once the slot opens', async ({ change }) => {
        let store: Store | null = null;
        const deviceAccess = mockStakingDeviceAccess({
            run: mockStakingDeviceAccessRun((_attemptId, callback) => {
                store?.dispatch(change());

                return callback();
            }),
        });
        const started = initStore({ deviceAccess });

        store = started.store;

        const result = await sign(store);

        expect(result.payload).toBe('cancelled');
        expect(started.adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(store)?.status).toBe('composed');
    });

    it('runs the adapter through the device access', async () => {
        const deviceAccess = mockStakingDeviceAccess();
        const { store } = initStore({ deviceAccess });

        const result = await sign(store);

        expect(deviceAccess.run).toHaveBeenCalledTimes(1);
        expect(deviceAccess.run).toHaveBeenCalledWith(result.meta.requestId, expect.any(Function));
    });

    it('stamps the deadline from the validity window', async () => {
        const { store } = initStore({
            composedStep: mockComposedStakingStep({ validityMs: 24_000 }),
        });

        await sign(store);

        const step = getStep(store);

        if (step?.status !== 'signed') throw new Error('Expected a signed step');

        expect(step.expiresAt).toBe(step.signingStartedAt + 24_000);
    });

    it('rejects when the signing dispatch was refused, without a device call', async () => {
        const dropSigning: Middleware = () => next => action =>
            stakingActions.stepSigning.match(action) ? action : next(action);
        const started = initStore({ middleware: [dropSigning] });

        const result = await sign(started.store);

        expect(result.payload).toBe('step-not-ready');
        expect(started.adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(started.store)?.status).toBe('composed');
    });

    it('rejects a step that is not composed', async () => {
        const { store, adapter } = initStore({ composedStep: null });
        const result = await sign(store);

        expect(result.payload).toBe('step-not-ready');
        expect(adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(store)?.status).toBe('pending');
    });

    it('rejects a fee level that is missing or not final', async () => {
        const { low: _low, ...feeLevels } = mockStakingFeeLevels({
            custom: mockStakingErrorFeeLevel(),
        });
        const { store, adapter } = initStore({
            composedStep: mockComposedStakingStep({ feeLevels }),
        });

        expect((await sign(store, 'low')).payload).toBe('step-not-ready');
        expect((await sign(store, 'custom')).payload).toBe('step-not-ready');
        expect(adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(store)?.status).toBe('composed');
    });

    it('resets the step and reports when the device or the app cancels', async () => {
        const { store, analytics } = initStore({
            signStep: mock(() =>
                Promise.reject(new StakingAdapterError(STAKING_SIGNING_ERROR_CODES.cancelled)),
            ),
        });
        const result = await sign(store);

        expect(result.payload).toBe('cancelled');
        expect(getStep(store)).toMatchObject({ status: 'composed', composed, error: null });
        expect(analytics.report).toHaveBeenCalledWith(cancelledPayload);
    });

    it('resets the step with expired on the validity timeout', async () => {
        const { store, analytics } = initStore({
            signStep: mock(() =>
                Promise.reject(new StakingAdapterError(STAKING_SIGNING_ERROR_CODES.expired)),
            ),
        });
        const result = await sign(store);

        expect(result.payload).toBe('step-expired');
        expect(getStep(store)).toMatchObject({
            status: 'composed',
            error: { kind: 'expired', code: null },
        });
        expect(analytics.report).not.toHaveBeenCalled();
    });

    it('resets the step with the failure code otherwise', async () => {
        const { store } = initStore({
            signStep: mock(() => Promise.reject(new StakingAdapterError('Failure_DataError'))),
        });
        const result = await sign(store);

        expect(result.payload).toBe('adapter-failed');
        expect(getStep(store)).toMatchObject({
            status: 'composed',
            error: { kind: 'sign-failed', code: 'Failure_DataError' },
        });
        expect(console.warn).toHaveBeenCalledWith(
            'Staking step stake sign failed: Failure_DataError',
        );
    });

    it('treats a step reset before the device slot opens as cancelled', async () => {
        let store: Store | null = null;
        const deviceAccess = mockStakingDeviceAccess({
            run: mockStakingDeviceAccessRun((_attemptId, callback) => {
                cancelCurrentAttempt(store);

                return callback();
            }),
        });
        const started = initStore({ deviceAccess });

        store = started.store;

        const result = await sign(store);

        expect(result.payload).toBe('cancelled');
        expect(started.adapter.signStep).not.toHaveBeenCalled();
        expect(getStep(store)?.status).toBe('composed');
        expect(started.analytics.report).toHaveBeenCalledWith(cancelledPayload);
    });

    it('drops a signature that arrives after a cancel', async () => {
        let store: Store | null = null;
        const started = initStore({
            signStep: mock(() => {
                cancelCurrentAttempt(store);

                return Promise.resolve(signed);
            }),
        });

        store = started.store;

        const result = await sign(store);

        expect(result.payload).toBe('cancelled');
        expect(getStep(store)).toMatchObject({ status: 'composed', error: null });
        expect(started.analytics.report).toHaveBeenCalledWith(cancelledPayload);
    });
});
