import {
    type PlanOperationParams,
    STAKING_OPERATION_ERROR_CODES,
    StakingAdapterError,
    type StakingOperationOptions,
    type StakingPlan,
    type StakingPlanTarget,
    type StakingProductDescriptor,
    type StakingStep,
} from '@suite-common/earn-staking-common';
import { CARDANO_ALWAYS_ABSTAIN_DREP_ID } from '@trezor/network-cardano-suite-common';
import { exhaustive } from '@trezor/type-utils';

import { CARDANO_CURRENT_DREP_OPTION, CARDANO_DREP_OPTION_KEY } from './constants';
import { CARDANO_PRODUCT_ERROR_CODES, type CardanoStepPayload } from './types';
import {
    getCardanoVoteDrep,
    getParsedCardanoStakingInfo,
    isCardanoStakeKeyRegistered,
    selectCardanoDelegationPool,
} from './utils';
import { isPositiveStakingAmount } from '../../utils/stakingAmounts';

const toStep = (payload: CardanoStepPayload): StakingStep => ({
    id: payload.kind,
    kind: payload.kind,
    awaitConfirmation: false,
    review: 'device-only',
    payload,
});

type CardanoDrepChoice =
    | { kind: 'absent' }
    | { kind: 'current' }
    | { kind: 'drep'; drepId: string }
    | { kind: 'invalid' };

const getCardanoDrepChoice = (options: StakingOperationOptions): CardanoDrepChoice => {
    const value = options[CARDANO_DREP_OPTION_KEY];

    if (value === undefined) {
        return { kind: 'absent' };
    }

    if (value === CARDANO_CURRENT_DREP_OPTION) {
        return { kind: 'current' };
    }

    if (typeof value === 'string' && getCardanoVoteDrep(value) !== null) {
        return { kind: 'drep', drepId: value };
    }

    return { kind: 'invalid' };
};

export type CardanoDelegationPools = {
    poolIds: readonly string[];
    defaultPoolId: string;
};

export type PlanCardanoOperationParams = PlanOperationParams & {
    descriptor: StakingProductDescriptor;
    delegationPools: CardanoDelegationPools | null;
};

export const planCardanoOperation = ({
    descriptor,
    delegationPools,
    account,
    operation,
    amount,
    options,
    productInfo,
}: PlanCardanoOperationParams): Promise<StakingPlan> => {
    const plan = (steps: StakingStep[], targets: StakingPlanTarget[]): Promise<StakingPlan> =>
        Promise.resolve({
            productId: descriptor.id,
            operation,
            amount,
            options,
            steps,
            targets,
        });

    const refuse = (code: string): Promise<StakingPlan> =>
        Promise.reject(new StakingAdapterError(code));

    const stakingInfo = getParsedCardanoStakingInfo({ account });
    const hasLiveVote = stakingInfo !== null && stakingInfo.drep !== null;
    const drepChoice = getCardanoDrepChoice(options);

    const isWithdrawalBlocked =
        stakingInfo !== null &&
        isPositiveStakingAmount(stakingInfo.rewards) &&
        stakingInfo.drep === null;

    switch (operation) {
        case 'stake': {
            if (delegationPools === null) {
                return refuse(STAKING_OPERATION_ERROR_CODES.notSupported);
            }

            if (drepChoice.kind === 'invalid') {
                return refuse(CARDANO_PRODUCT_ERROR_CODES.invalidDrep);
            }

            const poolId = selectCardanoDelegationPool({
                currentPoolId: stakingInfo?.poolId ?? null,
                targets: productInfo?.targets ?? [],
                ...delegationPools,
            });

            const getDelegationDrepId = (): string | null => {
                if (drepChoice.kind === 'drep') {
                    return drepChoice.drepId;
                }

                if (drepChoice.kind === 'current' && hasLiveVote) {
                    return null;
                }

                return CARDANO_ALWAYS_ABSTAIN_DREP_ID;
            };

            return plan(
                [
                    toStep({
                        kind: 'delegate',
                        register: !isCardanoStakeKeyRegistered(account),
                        poolId,
                        drepId: getDelegationDrepId(),
                    }),
                ],
                [{ address: poolId, providerId: descriptor.providerId }],
            );
        }
        case 'vote': {
            if (stakingInfo === null) {
                return refuse(CARDANO_PRODUCT_ERROR_CODES.stakeKeyNotRegistered);
            }

            switch (drepChoice.kind) {
                case 'absent':
                    return plan(
                        [toStep({ kind: 'vote', drepId: CARDANO_ALWAYS_ABSTAIN_DREP_ID })],
                        [],
                    );
                case 'drep':
                    return plan([toStep({ kind: 'vote', drepId: drepChoice.drepId })], []);
                case 'current':
                    return refuse(CARDANO_PRODUCT_ERROR_CODES.voteUnchanged);
                case 'invalid':
                    return refuse(CARDANO_PRODUCT_ERROR_CODES.invalidDrep);
                default:
                    return exhaustive(drepChoice);
            }
        }
        case 'unstake': {
            if (stakingInfo === null) {
                return refuse(CARDANO_PRODUCT_ERROR_CODES.stakeKeyNotRegistered);
            }

            if (isWithdrawalBlocked) {
                return refuse(CARDANO_PRODUCT_ERROR_CODES.missingDrep);
            }

            return plan([toStep({ kind: 'deregister' })], []);
        }
        case 'claim': {
            if (stakingInfo === null) {
                return refuse(CARDANO_PRODUCT_ERROR_CODES.stakeKeyNotRegistered);
            }

            if (
                !isPositiveStakingAmount(stakingInfo.rewards) ||
                stakingInfo.stakeAddress === null
            ) {
                return refuse(CARDANO_PRODUCT_ERROR_CODES.nothingToClaim);
            }

            if (isWithdrawalBlocked) {
                return refuse(CARDANO_PRODUCT_ERROR_CODES.missingDrep);
            }

            return plan([toStep({ kind: 'claim' })], []);
        }
        case 'withdraw':
        case 'redelegate':
            return refuse(STAKING_OPERATION_ERROR_CODES.notSupported);
        default:
            return exhaustive(operation);
    }
};
