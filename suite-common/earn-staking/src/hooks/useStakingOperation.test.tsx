/**
 * @jest-environment jsdom
 */
import { type UnknownAction, combineReducers, createAction } from '@reduxjs/toolkit';

import { type AnalyticsSharedEvents } from '@suite-common/analytics';
import { deviceInitialState } from '@suite-common/device';
import {
    type ComposedStakingStep,
    STAKING_SIGNING_ERROR_CODES,
    StakingAdapterError,
    type StakingAmount,
    type StakingPlan,
    type StakingProductAdapter,
    stakingAmountSchema,
} from '@suite-common/earn-staking-common';
import {
    mockComposedStakingStep,
    mockStakingPlan,
    mockStakingPosition,
    mockStakingProductAdapter,
    mockStakingProductDescriptor,
    mockStakingStep,
    mockStakingVoteAllocation,
} from '@suite-common/earn-staking-common/mocks';
import { messageSystemInitialState } from '@suite-common/message-system';
import type { TrezorDevice } from '@suite-common/suite-types';
import { mockSuiteDevice } from '@suite-common/suite-types/mocks';
import {
    act,
    createTestCompositionRoot,
    renderHookWithStoreProvider,
    waitFor,
} from '@suite-common/test-utils';
import {
    blockchainInitialState,
    fetchAndUpdateAccountThunk,
    initialWalletSettingsState,
    stellarContractTokensInitialState,
    transactionsInitialState,
    updateFeeInfoThunk,
} from '@suite-common/wallet-core';
import type { Account, FeeInfo, FeesState } from '@suite-common/wallet-types';
import { mockGetTradedAccountKeys, mockWalletAccount } from '@suite-common/wallet-types/mocks';
import { mockAnalytics } from '@trezor/analytics-uploader/mocks';
import { mock } from '@trezor/dependency-injection';
import { asNetworkSymbol } from '@trezor/network-module-types';

import {
    STAKING_COMPOSE_DEBOUNCE_MS,
    type UseStakingOperationParams,
    useStakingOperation,
} from './useStakingOperation';
import {
    mockStakingProductRepository,
    mockStakingQueryClient,
    mockStakingServices,
    mockStakingState,
} from '../../mocks';
import type {
    BroadcastStakingStepThunkDeps,
    BroadcastStakingStepThunkState,
} from '../engine/broadcastStakingStepThunk';
import type { CancelStakingStepThunkState } from '../engine/cancelStakingStepThunk';
import type {
    ComposeStakingStepThunkDeps,
    ComposeStakingStepThunkState,
} from '../engine/composeStakingStepThunk';
import type { PlanStakingOperationThunkState } from '../engine/planStakingOperationThunk';
import type {
    SignStakingStepThunkDeps,
    SignStakingStepThunkState,
} from '../engine/signStakingStepThunk';
import { stakingActions, stakingReducer } from '../state/stakingReducer';
import { getStakingSessionKey } from '../state/stakingSessionKey';

jest.mock('@suite-common/wallet-core', () => ({
    ...jest.requireActual('@suite-common/wallet-core'),
    fetchAndUpdateAccountThunk: jest.fn(() => () => Promise.resolve()),
    // A test reports the rates the fetch brings with feeInfoLoaded.
    updateFeeInfoThunk: jest.fn(() => () => Promise.resolve()),
}));

type HookState = PlanStakingOperationThunkState &
    ComposeStakingStepThunkState &
    SignStakingStepThunkState &
    BroadcastStakingStepThunkState &
    CancelStakingStepThunkState;
type HookDeps = ComposeStakingStepThunkDeps &
    SignStakingStepThunkDeps &
    BroadcastStakingStepThunkDeps;

const eth = mockStakingProductDescriptor();
const account = mockWalletAccount({ symbol: asNetworkSymbol('eth') });
const position = mockStakingPosition();
const oneEth = stakingAmountSchema.parse('1000000000000000000');
const twoEth = stakingAmountSchema.parse('2000000000000000000');
const composed = mockComposedStakingStep();
const sessionKey = getStakingSessionKey({
    accountKey: account.key,
    productId: eth.id,
    operation: 'stake',
});
const selectedDevice = mockSuiteDevice({
    path: '1',
    state: { staticSessionId: account.deviceState },
});
// The network's rates in wei, as the fees reducer holds them.
const feeInfoWithRate = (feePerUnit: string): FeeInfo => ({
    blockHeight: 21_000_000,
    blockTime: 12,
    minFee: 1,
    maxFee: 100,
    minPriorityFee: 1,
    levels: [{ label: 'normal', feePerUnit, feeLimit: '21000', blocks: 3 }],
});
const feesState: FeesState = {
    [account.symbol]: { status: 'loaded', data: feeInfoWithRate('2100000000') },
};
const feeInfoLoaded = createAction<FeeInfo>('test/feeInfoLoaded');
const accountChanged = createAction<Account>('test/accountChanged');

const createDeferred = <TValue,>() => {
    let resolve: (value: TValue) => void = () => {};
    const promise = new Promise<TValue>(resolvePromise => {
        resolve = resolvePromise;
    });

    return { promise, resolve };
};

const planFor = (amount: StakingAmount | null) =>
    mockStakingPlan({ amount, steps: [mockStakingStep({ id: 'stake', kind: 'stake' })] });

// The Tron stake: a freeze that must confirm, then a vote that takes its allocation at compose.
const freezeAndVotePlanFor = (amount: StakingAmount | null) =>
    mockStakingPlan({
        amount,
        steps: [
            mockStakingStep({ id: 'freeze', kind: 'freeze', awaitConfirmation: true }),
            mockStakingStep({ id: 'vote', kind: 'vote' }),
        ],
    });

type RenderParams = Partial<UseStakingOperationParams> & {
    composeStep?: StakingProductAdapter['composeStep'];
    planOperation?: StakingProductAdapter['planOperation'];
    broadcastStep?: StakingProductAdapter['broadcastStep'];
    device?: TrezorDevice | null;
    fees?: FeesState;
};

const renderOperation = ({
    composeStep = mock(() => Promise.resolve(composed)),
    planOperation = mock(({ amount }) => Promise.resolve(planFor(amount))),
    broadcastStep = mock(() => Promise.resolve({ txid: 'tx-stake', pendingTransaction: null })),
    device = selectedDevice,
    fees = feesState,
    ...params
}: RenderParams = {}) => {
    const adapter = mockStakingProductAdapter({
        descriptor: eth,
        getPosition: mock(() => position),
        planOperation,
        composeStep,
        signStep: mock(() => Promise.resolve({ serializedTx: 'signed-stake', details: null })),
        broadcastStep,
    });
    const { services } = createTestCompositionRoot<HookDeps, HookState>({
        services: () => ({
            staking: mockStakingServices({
                stakingProductRepository: mockStakingProductRepository({
                    get: mock(() => adapter),
                }),
            }),
            queryClient: mockStakingQueryClient(),
            analytics: mockAnalytics<AnalyticsSharedEvents>(),
            getTradedAccountKeys: mockGetTradedAccountKeys(),
        }),
        reducer: {
            earn: combineReducers({ staking: stakingReducer }),
            wallet: combineReducers({
                accounts: (state = [account], action: UnknownAction) =>
                    accountChanged.match(action) ? [action.payload] : state,
                blockchain: (state = blockchainInitialState) => state,
                stellarContractTokens: (state = stellarContractTokensInitialState) => state,
                transactions: (state = transactionsInitialState) => state,
                settings: (state = initialWalletSettingsState) => state,
                fees: (state = fees, action: UnknownAction) =>
                    feeInfoLoaded.match(action)
                        ? { ...state, [account.symbol]: { status: 'loaded', data: action.payload } }
                        : state,
            }),
            device: (state = { ...deviceInitialState, selectedDevice: device ?? undefined }) =>
                state,
            notifications: (state = []) => state,
            tokenDefinitions: (state = {}) => state,
            messageSystem: (state = messageSystemInitialState) => state,
        },
        preloadedState: {
            earn: {
                staking: mockStakingState({
                    descriptors: [eth],
                    positions: { [account.key]: [position] },
                }),
            },
        },
    });
    const rendered = renderHookWithStoreProvider(
        (props: UseStakingOperationParams) => useStakingOperation(props),
        {
            services,
            initialProps: {
                accountKey: account.key,
                productId: eth.id,
                operation: 'stake',
                amount: oneEth,
                ...params,
            },
        },
    );

    return { ...rendered, adapter, store: services.store, services };
};

type Rendered = ReturnType<typeof renderOperation>;

const waitForComposed = ({ result }: Rendered) =>
    waitFor(() => {
        expect(result.current.step?.status).toBe('composed');
    });

const settle = () => act(() => jest.advanceTimersByTimeAsync(STAKING_COMPOSE_DEBOUNCE_MS));

const props = (params: Partial<UseStakingOperationParams> = {}): UseStakingOperationParams => ({
    accountKey: account.key,
    productId: eth.id,
    operation: 'stake',
    amount: oneEth,
    ...params,
});

// The freeze signed, pushed and mined, as the engine records it.
// A second form on the same store, as another surface showing the same operation.
const renderAnother = ({ services }: Rendered, params: Partial<UseStakingOperationParams> = {}) =>
    renderHookWithStoreProvider(
        (hookProps: UseStakingOperationParams) => useStakingOperation(hookProps),
        {
            services,
            initialProps: {
                accountKey: account.key,
                productId: eth.id,
                operation: 'stake',
                amount: oneEth,
                ...params,
            },
        },
    );

const freezeAttempt = { sessionKey, stepId: 'freeze', attemptId: 'freeze-attempt' };

// The freeze signed, as the engine records it.
const signFreeze = (store: Rendered['store']) =>
    act(() => {
        [
            stakingActions.stepSigning({
                ...freezeAttempt,
                feeLevel: 'normal',
                signingStartedAt: 1,
            }),
            stakingActions.stepSigned({
                ...freezeAttempt,
                signed: { serializedTx: 'signed-freeze', details: null },
            }),
        ].forEach(action => store.dispatch(action));
    });

// The signed freeze pushed and mined.
const mineFreeze = (store: Rendered['store']) =>
    act(() => {
        [
            stakingActions.stepBroadcasting(freezeAttempt),
            stakingActions.stepBroadcast({ ...freezeAttempt, txid: 'tx-freeze' }),
            stakingActions.stepConfirmed({ sessionKey, stepId: 'freeze', txid: 'tx-freeze' }),
        ].forEach(action => store.dispatch(action));
    });

const confirmFreeze = async (store: Rendered['store']) => {
    await signFreeze(store);
    await mineFreeze(store);
};

describe('useStakingOperation', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.mocked(fetchAndUpdateAccountThunk).mockClear();
        jest.mocked(updateFeeInfoThunk).mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('plans and composes the operation and exposes the composed step', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        const { result, adapter } = rendered;

        expect(result.current.sessionKey).toBe(sessionKey);
        expect(result.current.session?.plan.amount).toBe(oneEth);
        expect(result.current.step).toMatchObject({ id: 'stake', status: 'composed', composed });
        expect(result.current.composedLevels?.normal).toMatchObject({
            type: 'final',
            fee: '462000000000000',
        });
        expect(result.current.isComposing).toBe(false);
        expect(result.current.error).toBeNull();
        expect(adapter.planOperation).toHaveBeenCalledWith(
            expect.objectContaining({ operation: 'stake', amount: oneEth, options: {} }),
        );
        expect(adapter.composeStep).toHaveBeenCalledWith(
            expect.objectContaining({ customFee: null, stepOptions: {} }),
        );
    });

    it('passes the custom fee and the step options to the compose', async () => {
        const customFee = { feePerUnit: '25', feeLimit: '220000' };
        const stepOptions = { votes: mockStakingVoteAllocation({ TLuganodes: '3000000' }) };
        const rendered = renderOperation({ customFee, stepOptions });

        await waitForComposed(rendered);

        expect(rendered.adapter.composeStep).toHaveBeenCalledWith(
            expect.objectContaining({ customFee, stepOptions }),
        );
        expect(rendered.result.current.step).toMatchObject({ stepOptions });
    });

    it.each([
        { name: 'disabled', params: { enabled: false } },
        { name: 'without a product', params: { productId: null } },
    ])('plans nothing while $name', async ({ params }) => {
        const { result, adapter } = renderOperation(params);

        await settle();

        expect(adapter.planOperation).not.toHaveBeenCalled();
        expect(result.current.session).toBeNull();
        expect(result.current.step).toBeNull();
        expect(result.current.composedLevels).toBeNull();
    });

    it('replans once a changed amount settles, replacing the session', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        const { result, rerender, adapter } = rendered;
        const firstSessionId = result.current.session?.id;

        rerender({
            accountKey: account.key,
            productId: eth.id,
            operation: 'stake',
            amount: twoEth,
        });

        expect(adapter.planOperation).toHaveBeenCalledTimes(1);

        await settle();
        await waitFor(() => {
            expect(result.current.session?.plan.amount).toBe(twoEth);
        });
        await waitForComposed(rendered);

        expect(adapter.planOperation).toHaveBeenCalledTimes(2);
        expect(result.current.session?.id).not.toBe(firstSessionId);
    });

    it('does not replan when the options are rebuilt with the same values', async () => {
        const rendered = renderOperation({ options: { resource: 'energy' } });

        await waitForComposed(rendered);

        rendered.rerender({
            accountKey: account.key,
            productId: eth.id,
            operation: 'stake',
            amount: oneEth,
            options: { resource: 'energy' },
        });
        await settle();

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(1);
    });

    it('signs, cancels, signs again, broadcasts and discards through the engine', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        const { result, adapter, store } = rendered;

        const signed = await act(() => result.current.sign('normal'));

        expect(signed).toEqual({
            success: true,
            signed: { serializedTx: 'signed-stake', details: null },
            attempt: {
                sessionId: result.current.session?.id,
                stepId: 'stake',
                attemptId: expect.any(String),
            },
        });
        expect(result.current.step?.status).toBe('signed');

        act(() => result.current.cancel());
        await waitFor(() => {
            expect(result.current.step?.status).toBe('composed');
        });
        expect(adapter.planOperation).toHaveBeenCalledTimes(1);

        const signedAgain = await act(() => result.current.sign('normal'));

        if (!signedAgain.success) throw new Error('Expected the step to sign again');

        expect(await act(() => result.current.broadcast(signedAgain.attempt))).toEqual({
            success: true,
            txid: 'tx-stake',
        });
        expect(result.current.step).toBeNull();
        expect(result.current.session?.steps[0]).toMatchObject({
            status: 'done',
            txid: 'tx-stake',
        });

        act(() => result.current.discard());

        expect(store.getState().earn.staking.sessions[sessionKey]).toBeUndefined();
        expect(result.current.session).toBeNull();
    });

    it('keeps a compose failure on the step and composes again on retryPreparation', async () => {
        let composes = 0;
        const rendered = renderOperation({
            composeStep: mock(() => {
                composes += 1;

                return composes === 1
                    ? Promise.reject(new StakingAdapterError('fee-estimate-failed'))
                    : Promise.resolve(composed);
            }),
        });
        const { result } = rendered;

        await waitFor(() => {
            expect(result.current.error).toEqual({
                kind: 'compose-failed',
                code: 'fee-estimate-failed',
            });
        });
        expect(result.current.step?.status).toBe('pending');
        expect(result.current.isComposing).toBe(false);
        expect(result.current.composedLevels).toBeNull();

        act(() => result.current.retryPreparation());

        expect(result.current.isComposing).toBe(true);
        expect(result.current.error).toBeNull();

        await waitForComposed(rendered);

        expect(result.current.error).toBeNull();
    });

    it('composes again on a custom fee change without planning again', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        const customFee = { feePerUnit: '25', feeLimit: '220000' };

        rendered.rerender(props({ customFee }));

        expect(rendered.result.current.isComposing).toBe(true);

        await settle();
        await waitFor(() => {
            expect(rendered.result.current.isComposing).toBe(false);
        });

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(1);
        expect(rendered.adapter.composeStep).toHaveBeenCalledTimes(2);
        expect(rendered.adapter.composeStep).toHaveBeenLastCalledWith(
            expect.objectContaining({ customFee }),
        );
    });

    it('composes the next step once the first is done, and keeps the done step', async () => {
        const rendered = renderOperation({
            planOperation: mock(({ amount }) => Promise.resolve(freezeAndVotePlanFor(amount))),
        });

        await waitForComposed(rendered);
        await confirmFreeze(rendered.store);

        await waitFor(() => {
            expect(rendered.result.current.step).toMatchObject({ id: 'vote', status: 'composed' });
        });

        const votes = mockStakingVoteAllocation({ TLuganodes: '3000000' });

        rendered.rerender(props({ stepOptions: { votes } }));
        await settle();
        await waitFor(() => {
            expect(rendered.result.current.step).toMatchObject({ stepOptions: { votes } });
        });

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(1);
        expect(rendered.adapter.composeStep).toHaveBeenLastCalledWith(
            expect.objectContaining({ step: expect.objectContaining({ id: 'vote' }) }),
        );
        expect(rendered.result.current.session?.steps[0]).toMatchObject({
            id: 'freeze',
            status: 'done',
            txid: 'tx-freeze',
        });
    });

    it('hides the composed step and refuses to sign while a changed amount waits', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        rendered.rerender(props({ amount: twoEth }));

        const { result, adapter } = rendered;

        expect(result.current.session).toBeNull();
        expect(result.current.step).toBeNull();
        expect(result.current.composedLevels).toBeNull();
        expect(result.current.isComposing).toBe(true);
        expect(await act(() => result.current.sign('normal'))).toEqual({
            success: false,
            rejection: 'step-not-ready',
        });
        expect(adapter.signStep).not.toHaveBeenCalled();
    });

    it('reports a plan failure with the product code and plans again on retry', async () => {
        let plans = 0;
        const rendered = renderOperation({
            planOperation: mock(({ amount }) => {
                plans += 1;

                return plans === 2
                    ? Promise.reject(new StakingAdapterError('amount-below-minimum'))
                    : Promise.resolve(planFor(amount));
            }),
        });

        await waitForComposed(rendered);

        const { result, rerender } = rendered;

        rerender(props({ amount: twoEth }));
        await settle();
        await waitFor(() => {
            expect(result.current.error).toEqual({
                kind: 'plan-failed',
                code: 'amount-below-minimum',
            });
        });

        expect(result.current.step).toBeNull();
        expect(result.current.isComposing).toBe(false);

        act(() => result.current.retryPreparation());

        await waitForComposed(rendered);

        expect(result.current.session?.plan.amount).toBe(twoEth);
        expect(result.current.error).toBeNull();
    });

    it('hides the composed step while disabled', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        rendered.rerender(props({ enabled: false }));

        expect(rendered.result.current.step).toBeNull();
        expect(rendered.result.current.composedLevels).toBeNull();
        expect(rendered.result.current.isComposing).toBe(false);
    });

    it('plans once, after the debounce, when it is enabled with new inputs', async () => {
        const rendered = renderOperation({ enabled: false, amount: null });

        rendered.rerender(props({ enabled: true, amount: oneEth }));

        expect(rendered.adapter.planOperation).not.toHaveBeenCalled();

        await settle();
        await waitForComposed(rendered);
        await settle();

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(1);
    });

    it('keeps a signed step shown, and plans nothing, while the inputs change', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);
        await act(() => rendered.result.current.sign('normal'));

        rendered.rerender(props({ amount: twoEth }));
        await settle();

        expect(rendered.result.current.step?.status).toBe('signed');
        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(1);
    });

    it('keeps the amount the user returned to when the plan they left resolves late', async () => {
        const lateTwoEthPlan = createDeferred<StakingPlan>();
        const rendered = renderOperation({
            planOperation: mock(({ amount }) =>
                amount === twoEth ? lateTwoEthPlan.promise : Promise.resolve(planFor(amount)),
            ),
        });

        await waitForComposed(rendered);

        rendered.rerender(props({ amount: twoEth }));
        await settle();
        rendered.rerender(props({ amount: oneEth }));
        await settle();
        await act(async () => {
            lateTwoEthPlan.resolve(planFor(twoEth));
            await Promise.resolve();
        });
        await settle();
        await waitForComposed(rendered);

        expect(rendered.result.current.session?.plan.amount).toBe(oneEth);
        expect((await act(() => rendered.result.current.sign('normal'))).success).toBe(true);
        expect(rendered.adapter.signStep).toHaveBeenCalledWith(
            expect.objectContaining({ plan: expect.objectContaining({ amount: oneEth }) }),
        );
    });

    it('starts no session from a plan that resolves after a discard', async () => {
        const lateTwoEthPlan = createDeferred<StakingPlan>();
        const rendered = renderOperation({
            planOperation: mock(({ amount }) =>
                amount === twoEth ? lateTwoEthPlan.promise : Promise.resolve(planFor(amount)),
            ),
        });

        await waitForComposed(rendered);

        rendered.rerender(props({ amount: twoEth }));
        await settle();
        act(() => rendered.result.current.discard());
        await act(async () => {
            lateTwoEthPlan.resolve(planFor(twoEth));
            await Promise.resolve();
        });
        await settle();

        expect(rendered.store.getState().earn.staking.sessions[sessionKey]).toBeUndefined();
        expect(rendered.result.current.session).toBeNull();
        expect(rendered.result.current.isComposing).toBe(false);
    });

    it('starts no session from a plan that resolves after the hook unmounted', async () => {
        const lateTwoEthPlan = createDeferred<StakingPlan>();
        const rendered = renderOperation({
            planOperation: mock(({ amount }) =>
                amount === twoEth ? lateTwoEthPlan.promise : Promise.resolve(planFor(amount)),
            ),
        });

        await waitForComposed(rendered);

        rendered.rerender(props({ amount: twoEth }));
        await settle();
        rendered.unmount();
        await act(async () => {
            lateTwoEthPlan.resolve(planFor(twoEth));
            await Promise.resolve();
        });

        expect(rendered.store.getState().earn.staking.sessions[sessionKey]?.plan.amount).toBe(
            oneEth,
        );
    });

    it('refuses to sign the previous custom fee after a rejected custom fee edit', async () => {
        const rendered = renderOperation({ customFee: { feePerUnit: '25' } });

        await waitForComposed(rendered);

        rendered.rerender(props({ customFee: { feePerUnit: '' } }));
        await settle();
        await waitFor(() => {
            expect(rendered.result.current.error).toEqual({
                kind: 'compose-failed',
                code: 'invalid-custom-fee',
            });
        });

        expect(await act(() => rendered.result.current.sign('normal'))).toEqual({
            success: false,
            rejection: 'step-not-ready',
        });
        expect(rendered.adapter.signStep).not.toHaveBeenCalled();
    });

    it('refuses a confirmation of a signing another one replaced', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        const first = await act(() => rendered.result.current.sign('normal'));

        if (!first.success) throw new Error('Expected the first signing to succeed');

        act(() => rendered.result.current.cancel());
        rendered.rerender(props({ amount: twoEth }));
        await settle();
        await waitForComposed(rendered);
        await act(() => rendered.result.current.sign('normal'));

        expect(await act(() => rendered.result.current.broadcast(first.attempt))).toEqual({
            success: false,
            rejection: 'attempt-superseded',
        });
        expect(rendered.adapter.broadcastStep).not.toHaveBeenCalled();
        expect(rendered.result.current.step?.status).toBe('signed');
    });

    it('returns the rejection of a signing the surface can act on', async () => {
        const rendered = renderOperation({ device: null });

        await waitForComposed(rendered);

        expect(await act(() => rendered.result.current.sign('normal'))).toEqual({
            success: false,
            rejection: 'device-not-selected',
        });
    });

    it('broadcasts the same signed attempt again after a failed push', async () => {
        let pushes = 0;
        const rendered = renderOperation({
            broadcastStep: mock(() => {
                pushes += 1;

                return pushes === 1
                    ? Promise.reject(new StakingAdapterError('push-timeout'))
                    : Promise.resolve({ txid: 'tx-stake', pendingTransaction: null });
            }),
        });

        await waitForComposed(rendered);

        const signed = await act(() => rendered.result.current.sign('normal'));

        if (!signed.success) throw new Error('Expected the step to sign');

        expect(await act(() => rendered.result.current.broadcast(signed.attempt))).toEqual({
            success: false,
            rejection: 'adapter-failed',
        });
        expect(rendered.result.current.error).toEqual({
            kind: 'broadcast-failed',
            code: 'push-timeout',
        });
        expect(await act(() => rendered.result.current.broadcast(signed.attempt))).toEqual({
            success: true,
            txid: 'tx-stake',
        });
        expect(rendered.adapter.broadcastStep).toHaveBeenCalledTimes(2);
    });

    it('fetches live rates over preloaded ones and composes once they arrive', async () => {
        const rendered = renderOperation({
            fees: {
                [account.symbol]: { status: 'preloaded', data: feeInfoWithRate('1000000000') },
            },
        });

        await settle();

        expect(updateFeeInfoThunk).toHaveBeenCalledWith({ networkSymbol: account.symbol });
        expect(rendered.adapter.composeStep).not.toHaveBeenCalled();
        expect(rendered.result.current.isComposing).toBe(true);

        act(() => {
            rendered.store.dispatch(feeInfoLoaded(feeInfoWithRate('2100000000')));
        });
        await waitForComposed(rendered);

        expect(rendered.adapter.composeStep).toHaveBeenCalledTimes(1);
        expect(rendered.adapter.composeStep).toHaveBeenCalledWith(
            expect.objectContaining({
                feeInfo: expect.objectContaining({
                    levels: [expect.objectContaining({ feePerUnit: '2.1' })],
                }),
            }),
        );
    });

    it('composes again on new rates, but keeps a signed step on its quote', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        act(() => {
            rendered.store.dispatch(feeInfoLoaded(feeInfoWithRate('5300000000')));
        });
        await waitFor(() => {
            expect(rendered.adapter.composeStep).toHaveBeenCalledTimes(2);
        });
        expect(rendered.adapter.composeStep).toHaveBeenLastCalledWith(
            expect.objectContaining({
                feeInfo: expect.objectContaining({
                    levels: [expect.objectContaining({ feePerUnit: '5.3' })],
                }),
            }),
        );

        await waitFor(() => {
            expect(rendered.result.current.isComposing).toBe(false);
        });
        expect((await act(() => rendered.result.current.sign('normal'))).success).toBe(true);
        act(() => {
            rendered.store.dispatch(feeInfoLoaded(feeInfoWithRate('7000000000')));
        });
        await settle();

        expect(rendered.adapter.composeStep).toHaveBeenCalledTimes(2);
        expect(rendered.result.current.step?.status).toBe('signed');
    });

    it('lets another form take over the session without planning back over it', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        const other = renderAnother(rendered, { amount: twoEth });

        await settle();
        await waitFor(() => {
            expect(other.result.current.step?.status).toBe('composed');
        });
        await settle();

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(2);
        expect(rendered.result.current.session).toBeNull();
        expect(rendered.result.current.isComposing).toBe(false);
        expect(rendered.result.current.error).toEqual({
            kind: 'plan-failed',
            code: 'session-replaced',
        });
        expect(await act(() => rendered.result.current.sign('normal'))).toEqual({
            success: false,
            rejection: 'step-not-ready',
        });

        act(() => rendered.result.current.discard());

        expect(rendered.store.getState().earn.staking.sessions[sessionKey]?.plan.amount).toBe(
            twoEth,
        );
    });

    it('signs only the custom fee the form returned to, not one composed on the way', async () => {
        const heldComposes: Array<() => void> = [];
        const rendered = renderOperation({
            customFee: { feePerUnit: '25' },
            composeStep: mock<StakingProductAdapter['composeStep']>(({ customFee }) => {
                const composedForFee = mockComposedStakingStep({
                    unsignedTx: { fee: customFee?.feePerUnit },
                });

                if (customFee?.feePerUnit !== '42') return Promise.resolve(composedForFee);

                return new Promise<ComposedStakingStep>(resolve => {
                    heldComposes.push(() => resolve(composedForFee));
                });
            }),
        });

        await waitForComposed(rendered);

        rendered.rerender(props({ customFee: { feePerUnit: '42' } }));
        await settle();
        rendered.rerender(props({ customFee: { feePerUnit: '25' } }));
        await act(async () => {
            heldComposes.forEach(release => release());
            await Promise.resolve();
        });

        expect(rendered.result.current.isComposing).toBe(true);
        expect((await act(() => rendered.result.current.sign('normal'))).success).toBe(false);

        await settle();
        await waitFor(() => {
            expect(rendered.result.current.isComposing).toBe(false);
        });
        await act(() => rendered.result.current.sign('normal'));

        expect(rendered.adapter.signStep).toHaveBeenCalledWith(
            expect.objectContaining({
                composedStep: expect.objectContaining({ unsignedTx: { fee: '25' } }),
            }),
        );
    });

    it('neither composes nor signs the vote while the form is disabled', async () => {
        const rendered = renderOperation({
            planOperation: mock(({ amount }) => Promise.resolve(freezeAndVotePlanFor(amount))),
        });

        await waitForComposed(rendered);

        rendered.rerender(props({ enabled: false }));
        await confirmFreeze(rendered.store);
        await settle();

        expect(rendered.result.current.step).toMatchObject({ id: 'vote', status: 'pending' });
        expect(rendered.adapter.composeStep).toHaveBeenCalledTimes(1);
        expect(await act(() => rendered.result.current.sign('normal'))).toEqual({
            success: false,
            rejection: 'step-not-ready',
        });
    });

    it('keeps the result of a signed session it took over instead of planning again', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        const signed = await act(() => rendered.result.current.sign('normal'));

        if (!signed.success) throw new Error('Expected the step to sign');

        rendered.unmount();

        const resumed = renderAnother(rendered);

        expect(resumed.result.current.step?.status).toBe('signed');

        await act(() => resumed.result.current.broadcast(signed.attempt));
        await settle();

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(1);
        expect(resumed.result.current.session?.steps[0]).toMatchObject({
            status: 'done',
            txid: 'tx-stake',
        });
    });

    it('composes nothing again after a cancel, and keeps a signing failure shown', async () => {
        let signs = 0;
        const rendered = renderOperation();

        rendered.adapter.signStep = mock(() => {
            signs += 1;

            return signs === 1
                ? Promise.resolve({ serializedTx: 'signed-stake', details: null })
                : Promise.reject(new StakingAdapterError(STAKING_SIGNING_ERROR_CODES.failed));
        });

        await waitForComposed(rendered);
        await act(() => rendered.result.current.sign('normal'));
        act(() => rendered.result.current.cancel());
        await settle();

        expect(rendered.result.current.step?.status).toBe('composed');
        expect(rendered.result.current.isComposing).toBe(false);

        await act(() => rendered.result.current.sign('normal'));
        await settle();

        expect(rendered.result.current.error).toEqual({
            kind: 'sign-failed',
            code: STAKING_SIGNING_ERROR_CODES.failed,
        });
        expect(rendered.adapter.composeStep).toHaveBeenCalledTimes(1);
    });

    it('lets a second form adopt the vote the first composed with the same inputs', async () => {
        const votes = mockStakingVoteAllocation({ TLuganodes: '3000000' });
        const rendered = renderOperation({
            planOperation: mock(({ amount }) => Promise.resolve(freezeAndVotePlanFor(amount))),
            stepOptions: { votes },
        });

        await waitForComposed(rendered);
        await signFreeze(rendered.store);

        const other = renderAnother(rendered, { stepOptions: { votes } });

        await mineFreeze(rendered.store);
        await settle();
        await waitFor(() => {
            expect(rendered.result.current.step).toMatchObject({ id: 'vote', status: 'composed' });
        });
        await settle();

        expect(rendered.result.current.isComposing).toBe(false);
        expect(other.result.current.isComposing).toBe(false);
        expect(other.result.current.step).toMatchObject({ id: 'vote', status: 'composed' });
    });

    it('composes the quote again when the spendable balance changes', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        act(() => {
            rendered.store.dispatch(
                accountChanged({ ...account, availableBalance: '5000000000000000000' }),
            );
        });
        await waitFor(() => {
            expect(rendered.adapter.composeStep).toHaveBeenCalledTimes(2);
        });
    });

    it('resumes a vote on its saved allocation when the form gives none yet', async () => {
        const votes = mockStakingVoteAllocation({ TLuganodes: '3000000' });
        const rendered = renderOperation({
            planOperation: mock(({ amount }) => Promise.resolve(freezeAndVotePlanFor(amount))),
        });

        await waitForComposed(rendered);
        await confirmFreeze(rendered.store);
        rendered.rerender(props({ stepOptions: { votes } }));
        await settle();
        await waitFor(() => {
            expect(rendered.result.current.step).toMatchObject({ stepOptions: { votes } });
        });

        const composes = jest.mocked(rendered.adapter.composeStep).mock.calls.length;

        rendered.unmount();

        const resumed = renderAnother(rendered);

        await settle();

        expect(resumed.result.current.step).toMatchObject({
            id: 'vote',
            status: 'composed',
            stepOptions: { votes },
        });
        expect(rendered.adapter.composeStep).toHaveBeenCalledTimes(composes);
    });

    it('plans again after a discard once the form is enabled anew or retried', async () => {
        const rendered = renderOperation();

        await waitForComposed(rendered);

        act(() => rendered.result.current.discard());
        await settle();

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(1);

        rendered.rerender(props({ enabled: false }));
        rendered.rerender(props({ enabled: true }));
        await settle();
        await waitForComposed(rendered);

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(2);

        act(() => rendered.result.current.discard());
        act(() => rendered.result.current.retryPreparation());
        await settle();
        await waitForComposed(rendered);

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(3);
    });

    it('drops an old plan failure once a later plan succeeds', async () => {
        let plans = 0;
        const rendered = renderOperation({
            planOperation: mock(({ amount }) => {
                plans += 1;

                return plans === 1
                    ? Promise.reject(new StakingAdapterError('pool-state-unavailable'))
                    : Promise.resolve(planFor(amount));
            }),
        });

        await waitFor(() => {
            expect(rendered.result.current.error).toMatchObject({ kind: 'plan-failed' });
        });

        rendered.rerender(props({ amount: twoEth }));
        await settle();
        await waitForComposed(rendered);
        rendered.rerender(props({ amount: oneEth }));
        await settle();
        await waitForComposed(rendered);

        expect(rendered.adapter.planOperation).toHaveBeenCalledTimes(3);
        expect(rendered.result.current.error).toBeNull();
    });
});
