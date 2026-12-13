import {
    type PlanOperationParams,
    STAKING_OPERATION_ERROR_CODES,
    type SolanaStakeAccount,
    StakingAdapterError,
    type StakingAmount,
    type StakingPlan,
    type StakingPlanTarget,
    type StakingPosition,
    type StakingProductDescriptor,
    type StakingStep,
    type StakingStepReview,
} from '@suite-common/earn-staking-common';
import { exhaustive } from '@trezor/type-utils';
import { BigNumber } from '@trezor/utils';

import { SOLANA_PRODUCT_ERROR_CODES, type SolanaStepPayload } from './types';
import { doesSolanaUnstakeSplitStakeAccount } from './utils';
import { isPositiveStakingAmount } from '../../utils/stakingAmounts';

const toStep = (
    payload: SolanaStepPayload,
    review: StakingStepReview = 'app-and-device',
): StakingStep => ({
    id: payload.kind,
    kind: payload.kind,
    awaitConfirmation: false,
    review,
    payload,
});

const getStakeAccounts = (position: StakingPosition | null): readonly SolanaStakeAccount[] =>
    position?.details?.kind === 'solana-stake-accounts' ? position.details.stakeAccounts : [];

const hasPositiveAmount = (amount: StakingAmount | null): amount is StakingAmount =>
    amount !== null && isPositiveStakingAmount(amount);

export type PlanSolanaOperationParams = PlanOperationParams & {
    descriptor: StakingProductDescriptor;
    /** The vote account the product delegates to. */
    validator: string;
};

export const planSolanaOperation = ({
    descriptor,
    validator,
    operation,
    amount,
    position,
}: PlanSolanaOperationParams): Promise<StakingPlan> => {
    const validatorTarget: StakingPlanTarget = {
        address: validator,
        providerId: descriptor.providerId,
    };

    const plan = (steps: StakingStep[], targets: StakingPlanTarget[]): Promise<StakingPlan> =>
        Promise.resolve({
            productId: descriptor.id,
            operation,
            amount,
            options: {},
            steps,
            targets,
        });

    const refuse = (code: string): Promise<StakingPlan> =>
        Promise.reject(new StakingAdapterError(code));

    switch (operation) {
        case 'stake': {
            if (!hasPositiveAmount(amount)) {
                return refuse(SOLANA_PRODUCT_ERROR_CODES.amountRequired);
            }

            // A stake account delegates at least the protocol minimum, which the limits state.
            if (new BigNumber(amount).lt(descriptor.limits.minStakeAmount)) {
                return refuse(SOLANA_PRODUCT_ERROR_CODES.amountBelowMinimum);
            }

            return plan([toStep({ kind: 'stake', amount })], [validatorTarget]);
        }
        case 'unstake': {
            if (!hasPositiveAmount(amount)) {
                return refuse(SOLANA_PRODUCT_ERROR_CODES.amountRequired);
            }

            // An unstake that splits a stake account is reviewed on the device alone: the
            // account the split creates is seeded at signing, so the app has nothing to show.
            const review: StakingStepReview = doesSolanaUnstakeSplitStakeAccount({
                stakeAccounts: getStakeAccounts(position),
                amount,
            })
                ? 'device-only'
                : 'app-and-device';

            return plan([toStep({ kind: 'unstake', amount }, review)], [validatorTarget]);
        }
        case 'withdraw': {
            const withdrawable = position?.balances.withdrawable ?? null;

            if (!position?.operations.includes('withdraw') || !hasPositiveAmount(withdrawable)) {
                return refuse(SOLANA_PRODUCT_ERROR_CODES.nothingToWithdraw);
            }

            return plan([toStep({ kind: 'withdraw', amount: withdrawable })], []);
        }
        case 'claim':
        case 'vote':
        case 'redelegate':
            return refuse(STAKING_OPERATION_ERROR_CODES.notSupported);
        default:
            return exhaustive(operation);
    }
};
