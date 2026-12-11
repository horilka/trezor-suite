import { type AnalyticsDep, events } from '@suite-common/analytics';
import { type DeviceRootState, selectSelectedDevice } from '@suite-common/device';
import {
    STAKING_SIGNING_ERROR_CODES,
    type SignedStakingStep,
    type SignedStakingStepDetails,
    StakingAdapterError,
    type StakingFeeLevelLabel,
    type StakingSigningDevice,
    assertSignedStakingStep,
    signedStakingStepDetailsSchema,
} from '@suite-common/earn-staking-common';
import type { QueryClientDep } from '@suite-common/react-query';
import type { TrezorDevice } from '@suite-common/suite-types';
import {
    type AccountsRootState,
    type TransactionsRootState,
    type WalletSettingsRootState,
    selectAddressDisplayType,
} from '@suite-common/wallet-core';
import { AddressDisplayOptions } from '@suite-common/wallet-types';
import type { StaticSessionId } from '@trezor/connect-common';
import { type WithServices, createThunk } from '@trezor/redux-utils';

import type { StakingDep } from '../stakingServices';
import { callStakingAdapter, warnStakingAdapterFailure } from './callStakingAdapter';
import { STAKING_ENGINE_ACTION_PREFIX } from './constants';
import { getStakingStepParams } from './getStakingStepParams';
import type { StakingEngineRejection } from './stakingEngineRejection';
import { type StakingRootState, stakingActions } from '../state/stakingReducer';
import type { StakingSessionKey } from '../state/stakingSessionKey';
import {
    selectStakingSessionStep,
    selectStakingStepContext,
} from '../state/stakingSessionSelectors';
import { type StakingStepEvent, transitionStakingStep } from '../state/stakingStepTransition';

type SignStakingStepParams = {
    sessionKey: StakingSessionKey;
    feeLevel: StakingFeeLevelLabel;
    sessionId?: string;
};

// Only the params of a Connect call reach the kit, not the device entry with its features and
// metadata; an unacquired or unreadable device has nothing to sign with.
const toStakingSigningDevice = (device: TrezorDevice | undefined): StakingSigningDevice | null =>
    device?.type === 'acquired'
        ? {
              path: device.path,
              instance: device.instance,
              state: device.state,
              useEmptyPassphrase: device.useEmptyPassphrase,
          }
        : null;

type GetSigningDeviceParams = {
    device: TrezorDevice | undefined;
    accountDeviceState: StaticSessionId;
};

type GetSigningDeviceResult =
    | { success: true; device: StakingSigningDevice }
    | { success: false; rejection: 'device-not-selected' | 'device-mismatch' };

const getSigningDevice = ({
    device,
    accountDeviceState,
}: GetSigningDeviceParams): GetSigningDeviceResult => {
    const signingDevice = toStakingSigningDevice(device);

    if (signingDevice === null) {
        return { success: false, rejection: 'device-not-selected' };
    }

    if (signingDevice.state?.staticSessionId !== accountDeviceState) {
        return { success: false, rejection: 'device-mismatch' };
    }

    return { success: true, device: signingDevice };
};

export type SignStakingStepThunkState = StakingRootState &
    AccountsRootState &
    TransactionsRootState &
    DeviceRootState &
    WalletSettingsRootState;

export type SignStakingStepThunkDeps = WithServices<StakingDep & AnalyticsDep & QueryClientDep>;

export const signStakingStepThunk = createThunk<
    SignedStakingStep,
    SignStakingStepParams,
    {
        state: SignStakingStepThunkState;
        extra: SignStakingStepThunkDeps;
        rejectValue: StakingEngineRejection;
    }
>(
    `${STAKING_ENGINE_ACTION_PREFIX}/signStakingStep`,
    async (
        { sessionKey, feeLevel, sessionId },
        { dispatch, getState, extra, rejectWithValue, requestId: attemptId },
    ) => {
        const stepContext = selectStakingStepContext(getState(), sessionKey);

        if (!stepContext.success) {
            return rejectWithValue(stepContext.rejection);
        }

        const { session, step, account } = stepContext.context;

        if (sessionId !== undefined && session.id !== sessionId) {
            return rejectWithValue('session-replaced');
        }

        const signingDevice = getSigningDevice({
            device: selectSelectedDevice(getState()),
            accountDeviceState: account.deviceState,
        });

        if (!signingDevice.success) {
            return rejectWithValue(signingDevice.rejection);
        }

        const adapter = extra.services.staking.stakingProductRepository.get(session.plan.productId);

        const signingEvent: StakingStepEvent = {
            type: 'signing',
            attemptId,
            feeLevel,
            signingStartedAt: Date.now(),
        };

        const signingStep = transitionStakingStep(step, signingEvent);

        if (signingStep?.status !== 'signing') {
            return rejectWithValue('step-not-ready');
        }

        const attempt = { sessionKey, stepId: step.id, attemptId };

        const isAttemptSigning = () => {
            const current = selectStakingSessionStep(getState(), session, step.id);

            return current?.status === 'signing' && current.attemptId === attemptId;
        };

        const reportSigningCancelled = () =>
            extra.services.analytics.report({
                type: events.transactionCancelEvent.name,
                payload: { txType: 'stake', networkSymbol: account.symbol, stage: 'signing' },
            });

        dispatch(
            stakingActions.stepSigning({
                ...attempt,
                feeLevel: signingEvent.feeLevel,
                signingStartedAt: signingEvent.signingStartedAt,
            }),
        );

        if (!isAttemptSigning()) {
            return rejectWithValue('step-not-ready');
        }

        const signed = await callStakingAdapter(() =>
            extra.services.staking.deviceAccess.run(attemptId, () => {
                if (!isAttemptSigning()) {
                    throw new StakingAdapterError(STAKING_SIGNING_ERROR_CODES.cancelled);
                }

                // On mobile the slot may open after another device call, by when a sync may have
                // moved the account and the device may have been acquired again: read them now.
                const stepParams = getStakingStepParams({
                    state: getState(),
                    context: stepContext.context,
                    queryClient: extra.services.queryClient,
                });

                if (stepParams === null) {
                    throw new StakingAdapterError(STAKING_SIGNING_ERROR_CODES.cancelled);
                }

                const currentDevice = getSigningDevice({
                    device: selectSelectedDevice(getState()),
                    accountDeviceState: account.deviceState,
                });

                if (!currentDevice.success) {
                    throw new StakingAdapterError(
                        currentDevice.rejection === 'device-mismatch'
                            ? STAKING_SIGNING_ERROR_CODES.deviceMismatch
                            : STAKING_SIGNING_ERROR_CODES.cancelled,
                    );
                }

                const reportDetails = (details: SignedStakingStepDetails) => {
                    const parsed = signedStakingStepDetailsSchema.safeParse(details);

                    if (parsed.success && isAttemptSigning()) {
                        dispatch(
                            stakingActions.stepSigningDetails({ ...attempt, details: parsed.data }),
                        );
                    }
                };

                return adapter.signStep({
                    ...stepParams,
                    composedStep: signingStep.composed,
                    feeLevel,
                    reportDetails,
                    device: currentDevice.device,
                    chunkify:
                        selectAddressDisplayType(getState()) === AddressDisplayOptions.CHUNKED,
                });
            }),
        );

        if (!signed.success) {
            if (signed.code === STAKING_SIGNING_ERROR_CODES.cancelled) {
                dispatch(stakingActions.stepCancelled(attempt));

                reportSigningCancelled();

                return rejectWithValue('cancelled');
            }

            if (signed.code === STAKING_SIGNING_ERROR_CODES.expired) {
                dispatch(stakingActions.stepExpired(attempt));

                return rejectWithValue('step-expired');
            }

            warnStakingAdapterFailure(`step ${step.id} sign`, signed);

            dispatch(stakingActions.stepSignFailed({ ...attempt, code: signed.code }));

            return rejectWithValue('adapter-failed');
        }

        if (!isAttemptSigning()) {
            reportSigningCancelled();

            return rejectWithValue('cancelled');
        }

        assertSignedStakingStep(signed.payload);

        dispatch(stakingActions.stepSigned({ ...attempt, signed: signed.payload }));

        return signed.payload;
    },
);
