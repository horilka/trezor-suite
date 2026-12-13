import { stakingAmountSchema } from '@suite-common/earn-staking-common';
import type { GetTrezorBlockchainDep } from '@trezor/blockchain-core';
import type { GetTrezorConnectDep } from '@trezor/connect-common';
import type solana from '@trezor/network-solana/runtime';
import type {
    Connection,
    Fee,
    PrepareStakeSolTxErrorCode,
    PrepareStakeSolTxResponse,
} from '@trezor/network-solana/types';
import { z } from '@trezor/zod';

export type SolanaKitBlockchainDep = GetTrezorBlockchainDep<
    'estimateFee' | 'getInfo' | 'pushTransaction'
>;

export type SolanaKitConnectDep = GetTrezorConnectDep<'solanaSignTransaction'>;

export type SolanaKitDeps = SolanaKitBlockchainDep & SolanaKitConnectDep;

/** The Solana runtime, loaded on first use so its RPC client stays out of the main bundle. */
export type SolanaRuntime = Awaited<ReturnType<typeof solana>>;

export type SolanaStakingBuildParams = {
    runtime: SolanaRuntime;
    connection: Connection;
    /** The compute budget to build with; the runtime's default without one. */
    estimatedFee?: Fee;
};

/**
 * Builds the staking transaction of a step on the chain state the connection reads: the product
 * picks the runtime builder, the validator and the SDK source, the kit the budget and the
 * blockhash. Called for the draft the fee is estimated on, for the composed transaction and again
 * at signing, since a blockhash goes stale.
 */
export type SolanaStakingBuild = (
    params: SolanaStakingBuildParams,
) => Promise<PrepareStakeSolTxResponse>;

export const SOLANA_KIT_ERROR_CODES = {
    backendUnavailable: 'backend-unavailable',
    buildFailed: 'build-failed',
    feeEstimateFailed: 'fee-estimate-failed',
} as const;

export type SolanaKitErrorCode =
    (typeof SOLANA_KIT_ERROR_CODES)[keyof typeof SOLANA_KIT_ERROR_CODES];

// A build the chain state refuses is a fee level the form shows, under the message the legacy
// compose showed for it; any other failure is the kit's own error.
export const SOLANA_STALE_BUILD_MESSAGE_IDS = {
    INSUFFICIENT_ACTIVE_STAKE: 'TR_STAKE_SOL_STAKED_BALANCE_CHANGED',
    NO_CLAIMABLE_STAKE: 'TR_STAKE_SOL_NOTHING_TO_CLAIM',
    INVALID_FEE: 'TR_STAKE_SOL_FEE_ESTIMATE_INVALID',
} as const satisfies Partial<Record<PrepareStakeSolTxErrorCode, string>>;

export type SolanaStaleBuildErrorCode = keyof typeof SOLANA_STALE_BUILD_MESSAGE_IDS;

export const solanaComposedFeeSchema = z.strictObject({
    feePerUnit: z.string().min(1),
    feeLimit: z.string().min(1).optional(),
    feePerTx: z.string().min(1).optional(),
});

export type SolanaComposedFee = z.infer<typeof solanaComposedFeeSchema>;

export const solanaUnsignedTxSchema = z.strictObject({
    fee: solanaComposedFeeSchema,
    meta: z.strictObject({
        deviceAmountLamports: stakingAmountSchema,
        feeLamports: stakingAmountSchema,
        rentLamports: stakingAmountSchema,
        feeIncludingRentLamports: stakingAmountSchema,
        hasSplitInstruction: z.boolean(),
        lastValidBlockHeight: z.number().int().nonnegative(),
    }),
});

export type SolanaUnsignedTx = z.infer<typeof solanaUnsignedTxSchema>;

export const parseSolanaUnsignedTx = (unsignedTx: unknown): SolanaUnsignedTx =>
    solanaUnsignedTxSchema.parse(unsignedTx);
