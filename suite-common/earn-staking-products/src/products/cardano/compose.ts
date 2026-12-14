import {
    type ComposeStepParams,
    type ComposedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingAmount,
    type StakingStepOutput,
} from '@suite-common/earn-staking-common';
import {
    getCardanoPoolIdHex,
    getDelegationCertificates,
    getDeregistrationCertificate,
    getStakingPath,
    getVotingCertificates,
} from '@trezor/network-cardano-suite-common';
import { exhaustive } from '@trezor/type-utils';
import { BigNumber } from '@trezor/utils';

import {
    CARDANO_PRODUCT_ERROR_CODES,
    type CardanoStepPayload,
    parseCardanoStepPayload,
} from './types';
import { getCardanoVoteDrep, getParsedCardanoStakingInfo } from './utils';
import { composeCardanoTransaction } from '../../kits/cardano/compose';
import {
    type CardanoComposedPlan,
    type CardanoKitDeps,
    type CardanoPlanInputs,
    type CardanoWithdrawal,
    cardanoPlanInputsSchema,
    parseCardanoUnsignedTx,
} from '../../kits/cardano/types';
import {
    ZERO_STAKING_AMOUNT,
    isPositiveStakingAmount,
    toStakingAmount,
} from '../../utils/stakingAmounts';

const getRewardWithdrawal = (account: StakingAccount, stakingPath: string): CardanoWithdrawal => {
    const stakingInfo = getParsedCardanoStakingInfo({ account });

    if (stakingInfo === null) {
        throw new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.nothingToClaim);
    }

    const { rewards, stakeAddress } = stakingInfo;

    if (stakeAddress === null || !isPositiveStakingAmount(rewards)) {
        throw new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.nothingToClaim);
    }

    return { amount: rewards, path: stakingPath, stakeAddress };
};

const hasRewards = (account: StakingAccount): boolean => {
    const stakingInfo = getParsedCardanoStakingInfo({ account });

    return stakingInfo !== null && isPositiveStakingAmount(stakingInfo.rewards);
};

type GetCardanoPlanInputsParams = {
    account: StakingAccount;
    payload: CardanoStepPayload;
};

export const getCardanoPlanInputs = ({
    account,
    payload,
}: GetCardanoPlanInputsParams): CardanoPlanInputs => {
    const stakingPath = getStakingPath(account);

    switch (payload.kind) {
        case 'delegate': {
            const voteDrep = payload.drepId === null ? null : getCardanoVoteDrep(payload.drepId);

            if (payload.drepId !== null && voteDrep === null) {
                throw new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.invalidDrep);
            }

            return cardanoPlanInputsSchema.parse({
                certificates: [
                    ...getDelegationCertificates(
                        stakingPath,
                        getCardanoPoolIdHex(payload.poolId),
                        payload.register,
                    ),
                    ...(voteDrep === null ? [] : getVotingCertificates(stakingPath, voteDrep)),
                ],
                withdrawals: [],
            });
        }
        case 'deregister':
            return cardanoPlanInputsSchema.parse({
                certificates: [getDeregistrationCertificate(stakingPath)],
                withdrawals: hasRewards(account) ? [getRewardWithdrawal(account, stakingPath)] : [],
            });
        case 'claim':
            return { certificates: [], withdrawals: [getRewardWithdrawal(account, stakingPath)] };
        case 'vote': {
            const voteDrep = getCardanoVoteDrep(payload.drepId);

            if (voteDrep === null) {
                throw new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.invalidDrep);
            }

            const certificates = getVotingCertificates(stakingPath, voteDrep);

            return cardanoPlanInputsSchema.parse({ certificates, withdrawals: [] });
        }
        default:
            return exhaustive(payload);
    }
};

type GetCardanoOutputAmountParams = {
    account: StakingAccount;
    payload: CardanoStepPayload;
    plan: CardanoComposedPlan;
};

const getCardanoOutputAmount = ({
    account,
    payload,
    plan,
}: GetCardanoOutputAmountParams): StakingAmount => {
    switch (payload.kind) {
        case 'delegate':
        case 'deregister':
            return toStakingAmount(
                BigNumber.max(new BigNumber(account.availableBalance).minus(plan.totalSpent), 0),
            );
        case 'claim':
            return getRewardWithdrawal(account, getStakingPath(account)).amount;
        case 'vote':
            return ZERO_STAKING_AMOUNT;
        default:
            return exhaustive(payload);
    }
};

export const composeCardanoStep = async (
    { account, step, customFee }: ComposeStepParams,
    deps: CardanoKitDeps,
): Promise<ComposedStakingStep> => {
    const payload = parseCardanoStepPayload(step);
    const inputs = getCardanoPlanInputs({ account, payload });

    const toOutput = (amount: StakingAmount): StakingStepOutput => ({
        address: account.descriptor,
        amount,
    });

    const composed = await composeCardanoTransaction(
        { account, inputs, outputs: [toOutput(ZERO_STAKING_AMOUNT)], customFee },
        deps,
    );

    if (composed.unsignedTx === null) {
        return composed;
    }

    const { plan } = parseCardanoUnsignedTx(composed.unsignedTx);

    return { ...composed, outputs: [toOutput(getCardanoOutputAmount({ account, payload, plan }))] };
};
