import { useEffect, useReducer, useRef, useState } from 'react';
import { useSelector } from 'react-redux';

import type {
    SignedStakingStep,
    StakingAmount,
    StakingCustomFee,
    StakingFeeLevelLabel,
    StakingOperation,
    StakingOperationOptions,
    StakingProductId,
} from '@suite-common/earn-staking-common';
import {
    type AccountsRootState,
    type FeesRootState,
    selectAccountByKey,
    selectNetworkFeeStatus,
    selectRawNetworkFeeInfo,
    updateFeeInfoThunk,
} from '@suite-common/wallet-core';
import type { AccountKey } from '@suite-common/wallet-types';
import { useServices } from '@trezor/dependency-injection';
import type { PrecomposedLevels } from '@trezor/network-module-suite-common-types';
import { useCurrentRef, useDebouncedValue } from '@trezor/react-utils';
import { injectDispatch } from '@trezor/redux-utils';
import { isArrayMember } from '@trezor/utils';

import {
    type StakingSigningAttempt,
    broadcastStakingStepThunk,
} from '../engine/broadcastStakingStepThunk';
import { cancelStakingStepThunk } from '../engine/cancelStakingStepThunk';
import { composeStakingStepThunk } from '../engine/composeStakingStepThunk';
import { discardStakingSessionThunk } from '../engine/discardStakingSessionThunk';
import { planStakingOperationThunk } from '../engine/planStakingOperationThunk';
import { signStakingStepThunk } from '../engine/signStakingStepThunk';
import type { StakingEngineRejection } from '../engine/stakingEngineRejection';
import { toPrecomposedLevels } from '../fees/toPrecomposedLevels';
import type { StakingRootState } from '../state/stakingReducer';
import { type StakingSessionKey, getStakingSessionKey } from '../state/stakingSessionKey';
import { getStakingCurrentStep, selectStakingSession } from '../state/stakingSessionSelectors';
import {
    type StakingSessionStep,
    type StakingStepError,
    isStakingReviewStep,
} from '../state/stakingSessionStep';
import { type StakingSession, isStakingSessionActive } from '../state/stakingSessionsReducer';

export const STAKING_COMPOSE_DEBOUNCE_MS = 300;

const NO_OPTIONS: StakingOperationOptions = {};

const SUPERSEDED_REJECTIONS: readonly StakingEngineRejection[] = [
    'attempt-superseded',
    'session-replaced',
];

const increment = (count: number) => count + 1;

export type StakingOperationError = StakingStepError | { kind: 'plan-failed'; code: string | null };

export type StakingSignOutcome =
    | { success: true; signed: SignedStakingStep; attempt: StakingSigningAttempt }
    | { success: false; rejection: StakingEngineRejection };

export type StakingBroadcastOutcome =
    { success: true; txid: string } | { success: false; rejection: StakingEngineRejection };

type RequestFailure = {
    requestKey: string;
    code: string | null;
};

type ComposeFailure = {
    requestKey: string;
    refusal: StakingEngineRejection | null;
};

type SettledPlan = {
    planKey: string;
    sessionId: string;
};

type AbortableRequest = {
    abort: () => void;
};

export type UseStakingOperationParams = {
    accountKey: AccountKey;
    productId: StakingProductId | null;
    operation: StakingOperation;
    /** Null for an operation without one: a withdrawal, a claim, a vote. */
    amount: StakingAmount | null;
    options?: StakingOperationOptions;
    customFee?: StakingCustomFee;
    stepOptions?: StakingOperationOptions;
    /** False while the form is invalid: nothing is planned or composed. */
    enabled?: boolean;
};

export type StakingOperationViewModel = {
    sessionKey: StakingSessionKey | null;
    /** Null while it does not reflect the inputs, unless a step is under way. */
    session: StakingSession | null;
    step: StakingSessionStep | null;
    composedLevels: PrecomposedLevels | null;
    /** True from an input or rate change until the plan and the compose that follow it settle. */
    isComposing: boolean;
    error: StakingOperationError | null;
    sign: (feeLevel: StakingFeeLevelLabel) => Promise<StakingSignOutcome>;
    broadcast: (attempt: StakingSigningAttempt) => Promise<StakingBroadcastOutcome>;
    cancel: () => void;
    discard: () => void;
    /** Plans again after a plan failure, composes the current step again otherwise. */
    retryPreparation: () => void;
};

export const useStakingOperation = ({
    accountKey,
    productId,
    operation,
    amount,
    options = NO_OPTIONS,
    customFee,
    stepOptions,
    enabled = true,
}: UseStakingOperationParams): StakingOperationViewModel => {
    const { dispatch } = useServices(injectDispatch);

    const sessionKey =
        productId === null ? null : getStakingSessionKey({ accountKey, productId, operation });
    const storedSession = useSelector((state: StakingRootState) =>
        sessionKey === null ? null : selectStakingSession(state, sessionKey),
    );

    const isSessionActive = storedSession !== null && isStakingSessionActive(storedSession);

    const networkSymbol = useSelector(
        (state: AccountsRootState) => selectAccountByKey(state, accountKey)?.symbol,
    );
    const spendableBalance = useSelector(
        (state: AccountsRootState) => selectAccountByKey(state, accountKey)?.availableBalance,
    );
    const feeStatus = useSelector((state: FeesRootState) =>
        selectNetworkFeeStatus(state, networkSymbol),
    );
    const feeLevels = useSelector(
        (state: FeesRootState) => selectRawNetworkFeeInfo(state, networkSymbol)?.levels,
    );

    // Preloaded rates are the defaults the app starts with: the step is composed once the
    // network's own arrive, or once fetching them failed, and again whenever the rates change.
    const isWaitingForRates =
        feeStatus === null || feeStatus === 'preloaded' || feeStatus === 'loading';
    const needsLiveRates =
        enabled && networkSymbol !== undefined && (feeStatus === null || feeStatus === 'preloaded');

    const planInputs = { amount, options };
    const planInputsRef = useCurrentRef(planInputs);

    const livePlanKey = `${sessionKey}|${JSON.stringify(planInputs)}`;
    const debouncedPlanKey = useDebouncedValue(livePlanKey, { delay: STAKING_COMPOSE_DEBOUNCE_MS });

    const [planAttempt, replan] = useReducer(increment, 0);
    const [composeAttempt, recompose] = useReducer(increment, 0);

    // A session already under way when the hook mounts is taken over, so its result stays once
    // it completes instead of being planned over.
    const [settledPlan, setSettledPlan] = useState<SettledPlan | null>(() =>
        isSessionActive && storedSession !== null
            ? { planKey: livePlanKey, sessionId: storedSession.id }
            : null,
    );
    const [planFailure, setPlanFailure] = useState<RequestFailure | null>(null);
    const [discardedPlanKey, setDiscardedPlanKey] = useState<string | null>(null);
    const [planningKey, setPlanningKey] = useState<string | null>(null);
    const [settledComposeAttempt, setSettledComposeAttempt] = useState(0);
    const [composeFailure, setComposeFailure] = useState<ComposeFailure | null>(null);

    const planRequestRef = useRef<AbortableRequest | null>(null);

    const planAttemptKey = `${livePlanKey}|${planAttempt}`;
    const failedPlan = planFailure?.requestKey === planAttemptKey ? planFailure : null;

    const isOwnSession =
        settledPlan !== null &&
        storedSession !== null &&
        settledPlan.sessionId === storedSession.id;
    const isPlanSettled = isOwnSession && settledPlan.planKey === livePlanKey;

    const isSessionReplaced =
        settledPlan?.planKey === livePlanKey &&
        storedSession !== null &&
        !isOwnSession &&
        planningKey !== planAttemptKey;

    const isPlanPending =
        enabled &&
        sessionKey !== null &&
        !isSessionActive &&
        discardedPlanKey !== livePlanKey &&
        !isPlanSettled &&
        !isSessionReplaced &&
        failedPlan === null;

    const planRequestKey =
        isPlanPending && debouncedPlanKey === livePlanKey ? planAttemptKey : null;

    const session =
        isOwnSession && (isSessionActive || (enabled && isPlanSettled && failedPlan === null))
            ? storedSession
            : null;

    const step = session === null ? null : getStakingCurrentStep(session);

    const isStepComposed =
        step !== null && (step.status === 'composed' || isStakingReviewStep(step));

    // Omitted step options keep what the step was composed with, as when resuming a vote.
    const composeInputs = {
        customFee,
        stepOptions: stepOptions ?? (isStepComposed ? step.stepOptions : NO_OPTIONS),
    };
    const composeInputsRef = useCurrentRef(composeInputs);

    const liveComposeKey = JSON.stringify(composeInputs);

    const debouncedComposeKey = useDebouncedValue(liveComposeKey, {
        delay: STAKING_COMPOSE_DEBOUNCE_MS,
    });

    const inputsKey = JSON.stringify({
        inputs: composeInputs,
        rates: feeLevels ?? null,
        balance: spendableBalance ?? null,
    });

    const composeTargetKey =
        enabled && session !== null && (step?.status === 'pending' || step?.status === 'composed')
            ? `${session.id}|${step.id}|${inputsKey}|${composeAttempt}`
            : null;

    const failedCompose =
        composeTargetKey !== null && composeFailure?.requestKey === composeTargetKey
            ? composeFailure
            : null;
    const isComposedForInputs = step?.status === 'composed' && step.inputsKey === inputsKey;
    const isComposeSettled =
        failedCompose !== null || (isComposedForInputs && settledComposeAttempt >= composeAttempt);

    const composeRequestKey =
        !isComposeSettled && debouncedComposeKey === liveComposeKey && !isWaitingForRates
            ? composeTargetKey
            : null;

    const isComposePending = composeTargetKey !== null && !isComposeSettled;
    const isComposing = isPlanPending || isComposePending;

    const isSignable =
        enabled && isComposedForInputs && !isComposing && failedCompose?.refusal == null;

    useEffect(() => {
        if (!needsLiveRates || networkSymbol === undefined) return;

        void dispatch(updateFeeInfoThunk({ networkSymbol }));
    }, [needsLiveRates, networkSymbol, dispatch]);

    // A discard keeps the form idle until it is enabled anew or its inputs change.
    useEffect(() => {
        if (enabled) return;

        setDiscardedPlanKey(null);
    }, [enabled]);

    useEffect(() => {
        if (planRequestKey === null || productId === null) return;

        setPlanningKey(planRequestKey);

        const inputs = planInputsRef.current;
        const request = dispatch(
            planStakingOperationThunk({
                accountKey,
                productId,
                operation,
                amount: inputs.amount,
                options: inputs.options,
            }),
        );

        planRequestRef.current = request;

        let isCancelled = false;

        void request.then(planned => {
            if (isCancelled) return;

            setPlanningKey(null);

            if (planStakingOperationThunk.fulfilled.match(planned)) {
                setSettledPlan({ planKey: livePlanKey, sessionId: planned.meta.sessionId });
                setPlanFailure(null);

                return;
            }

            if (!planStakingOperationThunk.rejected.match(planned)) return;

            const rejection = planned.payload;

            if (
                planned.meta.aborted ||
                (rejection !== undefined && isArrayMember(rejection, SUPERSEDED_REJECTIONS))
            ) {
                return;
            }

            setPlanFailure({
                requestKey: planRequestKey,
                code:
                    rejection === 'adapter-failed'
                        ? (planned.meta.code ?? null)
                        : (rejection ?? null),
            });
        });

        return () => {
            isCancelled = true;
            request.abort();
            setPlanningKey(current => (current === planRequestKey ? null : current));
        };
    }, [planRequestKey, livePlanKey, productId, accountKey, operation, planInputsRef, dispatch]);

    useEffect(() => {
        if (composeRequestKey === null || sessionKey === null) return;

        let isCancelled = false;

        const run = async () => {
            const inputs = composeInputsRef.current;

            const composedStep = await dispatch(
                composeStakingStepThunk({
                    sessionKey,
                    customFee: inputs.customFee,
                    stepOptions: inputs.stepOptions,
                    inputsKey,
                }),
            );

            if (isCancelled) return;

            if (composeStakingStepThunk.fulfilled.match(composedStep)) {
                setSettledComposeAttempt(composeAttempt);

                return;
            }

            const rejection = composedStep.payload;

            if (rejection !== undefined && isArrayMember(rejection, SUPERSEDED_REJECTIONS)) return;

            setComposeFailure({
                requestKey: composeRequestKey,
                refusal: rejection === 'adapter-failed' ? null : (rejection ?? null),
            });
        };

        void run();

        return () => {
            isCancelled = true;
        };
    }, [composeRequestKey, sessionKey, inputsKey, composeAttempt, composeInputsRef, dispatch]);

    const composedLevels = isStepComposed ? toPrecomposedLevels(step.composed) : null;

    const getError = (): StakingOperationError | null => {
        if (failedPlan !== null) {
            return { kind: 'plan-failed', code: failedPlan.code };
        }

        if (isSessionReplaced) {
            return { kind: 'plan-failed', code: 'session-replaced' };
        }

        if (isComposing) return null;

        if (failedCompose?.refusal != null) {
            return { kind: 'compose-failed', code: failedCompose.refusal };
        }

        return step?.error ?? null;
    };

    const sign = async (feeLevel: StakingFeeLevelLabel): Promise<StakingSignOutcome> => {
        if (sessionKey === null || session === null || step === null || !isSignable) {
            return { success: false, rejection: 'step-not-ready' };
        }

        const result = await dispatch(
            signStakingStepThunk({ sessionKey, feeLevel, sessionId: session.id }),
        );

        if (!signStakingStepThunk.fulfilled.match(result)) {
            return { success: false, rejection: result.payload ?? 'adapter-failed' };
        }

        const attempt = {
            sessionId: session.id,
            stepId: step.id,
            attemptId: result.meta.requestId,
        };

        return { success: true, signed: result.payload, attempt };
    };

    const broadcast = async (attempt: StakingSigningAttempt): Promise<StakingBroadcastOutcome> => {
        if (sessionKey === null) {
            return { success: false, rejection: 'session-not-found' };
        }

        const result = await dispatch(broadcastStakingStepThunk({ sessionKey, attempt }));

        if (!broadcastStakingStepThunk.fulfilled.match(result)) {
            return { success: false, rejection: result.payload ?? 'adapter-failed' };
        }

        return { success: true, txid: result.payload.txid };
    };

    const retryPreparation = () => {
        if (session === null) {
            setDiscardedPlanKey(null);
            setSettledPlan(null);
            replan();
        } else {
            recompose();
        }
    };

    const cancel = () => {
        if (sessionKey === null) return;

        void dispatch(cancelStakingStepThunk({ sessionKey }));
    };

    const discard = () => {
        if (sessionKey === null) return;

        planRequestRef.current?.abort();
        setDiscardedPlanKey(livePlanKey);

        if (isOwnSession) {
            void dispatch(discardStakingSessionThunk({ sessionKey, sessionId: storedSession.id }));
        }
    };

    return {
        sessionKey,
        session,
        step,
        composedLevels,
        isComposing,
        error: getError(),
        sign,
        broadcast,
        cancel,
        discard,
        retryPreparation,
    };
};
