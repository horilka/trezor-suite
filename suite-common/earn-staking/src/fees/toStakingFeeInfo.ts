import {
    type StakingFeeInfo,
    type StakingNetworkFeeLevel,
    stakingNetworkFeeLevelSchema,
} from '@suite-common/earn-staking-common';
import type { FeeInfo } from '@suite-common/wallet-types';
import type { FeeLevel } from '@trezor/connect-common';

const toStakingNetworkFeeLevel = (level: FeeLevel): StakingNetworkFeeLevel | null => {
    const parsed = stakingNetworkFeeLevelSchema.safeParse({
        label: level.label,
        feePerUnit: level.feePerUnit,
        blocks: level.blocks,
        ...(level.feeLimit === undefined ? {} : { feeLimit: level.feeLimit }),
        ...(level.maxFeePerGas === undefined ? {} : { maxFeePerGas: level.maxFeePerGas }),
        ...(level.maxPriorityFeePerGas === undefined
            ? {}
            : { maxPriorityFeePerGas: level.maxPriorityFeePerGas }),
    });

    return parsed.success ? parsed.data : null;
};

/**
 * Maps the app's converted fee info onto the contract: the low, normal and high levels with the
 * fields the kits price with. A block time the network does not report (-1) becomes 0.
 */
export const toStakingFeeInfo = (feeInfo: FeeInfo): StakingFeeInfo => ({
    blockHeight: Math.max(0, feeInfo.blockHeight),
    blockTime: Math.max(0, feeInfo.blockTime),
    levels: feeInfo.levels.flatMap(level => {
        const networkLevel = toStakingNetworkFeeLevel(level);

        return networkLevel === null ? [] : [networkLevel];
    }),
});
