import {
    type ComposedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingAmount,
    type StakingFeeLevel,
    type StakingStepOutput,
} from '@suite-common/earn-staking-common';
import { asCoinSymbol } from '@trezor/connect-common';
import { SOLANA_BLOCKHASH_VALIDITY_MS } from '@trezor/network-solana/constants';
import type { PrepareStakeSolTxErrorCode } from '@trezor/network-solana/types';
import { BigNumber, getOwnValue } from '@trezor/utils';

import { getSolanaConnection, loadSolanaRuntime } from './connection';
import {
    SOLANA_KIT_ERROR_CODES,
    SOLANA_STALE_BUILD_MESSAGE_IDS,
    type SolanaComposedFee,
    type SolanaKitBlockchainDep,
    type SolanaStakingBuild,
    type SolanaUnsignedTx,
    solanaUnsignedTxSchema,
} from './types';
import { toStakingAmount } from '../../utils/stakingAmounts';

export const SOLANA_STAKING_SIGNATURE_VALIDITY_MS = (SOLANA_BLOCKHASH_VALIDITY_MS * 4) / 5;

export type ComposeSolanaTransactionParams = {
    account: StakingAccount;
    build: SolanaStakingBuild;
    outputs: readonly StakingStepOutput[];
    /** What the operation takes from the balance besides the fee: the stake, nothing on an unstake or a withdrawal. */
    spentFromBalance: StakingAmount;
};

export const getSolanaBuildFailureCode = (errorCode: PrepareStakeSolTxErrorCode): string =>
    getOwnValue(SOLANA_STALE_BUILD_MESSAGE_IDS, errorCode) === undefined
        ? SOLANA_KIT_ERROR_CODES.buildFailed
        : errorCode;

// The chain state refused the transaction: the form shows why and composes
// again once the account refreshed. Any other failure is the kit's.
const toStaleBuildStep = (
    errorCode: PrepareStakeSolTxErrorCode,
    outputs: readonly StakingStepOutput[],
): ComposedStakingStep => {
    const messageId = getOwnValue(SOLANA_STALE_BUILD_MESSAGE_IDS, errorCode);

    if (messageId === undefined) {
        throw new StakingAdapterError(SOLANA_KIT_ERROR_CODES.buildFailed);
    }

    const normal = {
        type: 'error',
        error: errorCode,
        errorMessage: { id: messageId },
    } satisfies StakingFeeLevel;

    return { feeLevels: { normal }, outputs, unsignedTx: null, validityMs: null };
};

type PriceLevelParams = {
    account: StakingAccount;
    unsignedTx: SolanaUnsignedTx;
    spentFromBalance: StakingAmount;
};

// The fee the account pays includes the rent of a stake account it creates;
// the total the device shows is the amount it moves with that fee.
const priceLevel = ({
    account,
    unsignedTx,
    spentFromBalance,
}: PriceLevelParams): StakingFeeLevel => {
    const { fee, meta } = unsignedTx;

    if (
        new BigNumber(spentFromBalance)
            .plus(meta.feeIncludingRentLamports)
            .gt(account.availableBalance)
    ) {
        return { type: 'error', error: 'AMOUNT_NOT_ENOUGH_CURRENCY_FEE', errorMessage: null };
    }

    return {
        type: 'final',
        fee: meta.feeIncludingRentLamports,
        totalSpent: toStakingAmount(
            new BigNumber(meta.deviceAmountLamports).plus(meta.feeIncludingRentLamports),
        ),
        feePerUnit: fee.feePerUnit,
        feeLimit: fee.feeLimit ?? null,
        max: null,
        extras: {},
    };
};

export const composeSolanaTransaction = async (
    { account, build, outputs, spentFromBalance }: ComposeSolanaTransactionParams,
    deps: SolanaKitBlockchainDep,
): Promise<ComposedStakingStep> => {
    const runtime = await loadSolanaRuntime();
    const connection = await getSolanaConnection({ account, runtime }, deps);

    // The draft on the runtime's default budget is what the backend prices.
    const draft = await build({ runtime, connection });

    if (!draft.success) {
        return toStaleBuildStep(draft.errorCode, outputs);
    }

    const estimate = await deps.getTrezorBlockchain().estimateFee({
        coin: asCoinSymbol(account.symbol),
        request: {
            specific: {
                data: draft.txShim.serialize(),
                ...(draft.solanaTxMeta.rentLamports === '0'
                    ? {}
                    : { newAccountProgramName: 'staking' }),
            },
        },
    });

    const level = estimate.success ? estimate.payload.levels[0] : undefined;

    if (level === undefined) {
        throw new StakingAdapterError(SOLANA_KIT_ERROR_CODES.feeEstimateFailed);
    }

    const fee: SolanaComposedFee = {
        feePerUnit: level.feePerUnit,
        ...(level.feeLimit === undefined ? {} : { feeLimit: level.feeLimit }),
        ...(level.feePerTx === undefined ? {} : { feePerTx: level.feePerTx }),
    };

    const composed = await build({ runtime, connection, estimatedFee: fee });

    if (!composed.success) {
        return toStaleBuildStep(composed.errorCode, outputs);
    }

    const unsignedTx = solanaUnsignedTxSchema.parse({ fee, meta: composed.solanaTxMeta });

    return {
        feeLevels: { normal: priceLevel({ account, unsignedTx, spentFromBalance }) },
        outputs,
        unsignedTx,
        validityMs: SOLANA_STAKING_SIGNATURE_VALIDITY_MS,
    };
};
