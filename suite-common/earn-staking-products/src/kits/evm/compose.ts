import {
    type ComposedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingCustomFee,
    type StakingFeeInfo,
    type StakingFeeLevel,
    type StakingFeeLevelExtras,
    type StakingFeeLevelLabel,
    type StakingFeeLevels,
    type StakingNetworkFeeLevel,
} from '@suite-common/earn-staking-common';
import { asCoinSymbol } from '@trezor/connect-common';
import { fromGwei, fromWei, networkConfigBySymbol } from '@trezor/network-ethereum-suite-common';
import type { NetworkSymbol } from '@trezor/network-module-types';
import { BigNumber, getOwnValue, typedObjectFromEntries } from '@trezor/utils';

import {
    EVM_KIT_ERROR_CODES,
    type EvmContractCall,
    type EvmKitBlockchainDep,
    type EvmUnsignedTx,
} from './types';
import { toStakingAmount } from '../../utils/stakingAmounts';

export type ComposeEvmContractCallParams = {
    account: StakingAccount;
    call: EvmContractCall;
    feeInfo: StakingFeeInfo;
    customFee: StakingCustomFee | null;
    gasLimitReserve: number;
};

export const getEvmChainId = (networkSymbol: NetworkSymbol): number => {
    const chainId = getOwnValue(networkConfigBySymbol, networkSymbol)?.chainId;

    if (chainId === undefined) {
        throw new StakingAdapterError(EVM_KIT_ERROR_CODES.unsupportedNetwork);
    }

    return chainId;
};

// A network level, or the custom one the user's fee makes.
type PricedLevel = Omit<StakingNetworkFeeLevel, 'label'> & {
    label: StakingFeeLevelLabel;
    feeLimit: string;
};

type GetFeeLevelsParams = {
    feeInfo: StakingFeeInfo;
    customFee: StakingCustomFee | null;
    estimatedGasLimit: string;
};

// The network's levels pay the estimated gas limit;
// a custom level keeps the limit it was given.
const getFeeLevels = ({
    feeInfo,
    customFee,
    estimatedGasLimit,
}: GetFeeLevelsParams): PricedLevel[] => {
    const networkLevels = feeInfo.levels.map(level => ({ ...level, feeLimit: estimatedGasLimit }));

    if (customFee === null) {
        return networkLevels;
    }

    const customLevel = {
        label: 'custom',
        blocks: -1,
        ...customFee,
        feeLimit: customFee.feeLimit ?? estimatedGasLimit,
    } satisfies PricedLevel;

    return [...networkLevels, customLevel];
};

type PriceLevelParams = {
    level: PricedLevel;
    call: EvmContractCall;
    availableBalance: string;
    estimatedGasLimit: string;
};

const priceLevel = ({
    level,
    call,
    availableBalance,
    estimatedGasLimit,
}: PriceLevelParams): StakingFeeLevel => {
    const fee = fromGwei(level.maxFeePerGas ?? level.feePerUnit)
        .toWei('bignumber')
        .times(level.feeLimit);

    const totalSpent = fee.plus(call.value);

    if (totalSpent.gt(availableBalance)) {
        return { type: 'error', error: 'AMOUNT_NOT_ENOUGH_CURRENCY_FEE', errorMessage: null };
    }

    const extras: StakingFeeLevelExtras = {
        estimatedFeeLimit: estimatedGasLimit,
        ...(level.maxFeePerGas === undefined ? {} : { maxFeePerGas: level.maxFeePerGas }),
        ...(level.maxPriorityFeePerGas === undefined
            ? {}
            : { maxPriorityFeePerGas: level.maxPriorityFeePerGas }),
    };

    return {
        type: 'final',
        fee: toStakingAmount(fee),
        totalSpent: toStakingAmount(totalSpent),
        feePerUnit: level.feePerUnit,
        feeLimit: level.feeLimit,
        max: null,
        extras,
    };
};

export const composeEvmContractCall = async (
    { account, call, feeInfo, customFee, gasLimitReserve }: ComposeEvmContractCallParams,
    deps: EvmKitBlockchainDep,
): Promise<ComposedStakingStep> => {
    const chainId = getEvmChainId(account.symbol);

    // Every composed step needs a normal level; without the network's normal rate there is nothing
    // to price it at, so the form shows the failure with a retry instead of an empty picker.
    if (!feeInfo.levels.some(level => level.label === 'normal')) {
        throw new StakingAdapterError(EVM_KIT_ERROR_CODES.networkRatesUnavailable);
    }

    const estimate = await deps.getTrezorBlockchain().estimateFee({
        coin: asCoinSymbol(account.symbol),
        identity: account.deviceState,
        request: {
            blocks: [2],
            specific: {
                from: account.descriptor,
                to: call.to,
                value: fromWei(call.value).toWei('hex'),
                data: call.data,
            },
        },
    });

    const estimatedFeeLimit = estimate.success ? estimate.payload.levels[0]?.feeLimit : undefined;

    if (estimatedFeeLimit === undefined) {
        throw new StakingAdapterError(EVM_KIT_ERROR_CODES.feeEstimateFailed);
    }

    const estimatedGasLimit = new BigNumber(estimatedFeeLimit)
        .plus(gasLimitReserve)
        .integerValue(BigNumber.ROUND_DOWN)
        .toFixed();

    const feeLevels: StakingFeeLevels = typedObjectFromEntries(
        getFeeLevels({ feeInfo, customFee, estimatedGasLimit }).map(level => [
            level.label,
            priceLevel({
                level,
                call,
                availableBalance: account.availableBalance,
                estimatedGasLimit,
            }),
        ]),
    );

    const unsignedTx = {
        to: call.to,
        data: call.data,
        value: call.value,
        gasLimit: estimatedGasLimit,
        chainId,
    } satisfies EvmUnsignedTx;

    return {
        feeLevels,
        outputs: [{ address: call.to, amount: call.value }],
        unsignedTx,
        validityMs: null,
    };
};
