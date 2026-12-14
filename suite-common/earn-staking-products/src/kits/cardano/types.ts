import { stakingAmountSchema } from '@suite-common/earn-staking-common';
import type { GetTrezorBlockchainDep } from '@trezor/blockchain-core';
import type { GetTrezorConnectDep } from '@trezor/connect-common';
import { MessagesSchema as PROTO } from '@trezor/protobuf';
import { z } from '@trezor/zod';

export type CardanoKitBlockchainDep = GetTrezorBlockchainDep<'getInfo' | 'pushTransaction'>;

export type CardanoKitConnectDep = GetTrezorConnectDep<
    'cardanoComposeTransaction' | 'cardanoSignTransaction'
>;

export type CardanoKitDeps = CardanoKitBlockchainDep & CardanoKitConnectDep;

export const CARDANO_KIT_ERROR_CODES = {
    accountNotReady: 'account-not-ready',
    composeFailed: 'compose-failed',
    planNotFinal: 'plan-not-final',
    unsupportedNetwork: 'unsupported-network',
} as const;

export type CardanoKitErrorCode =
    (typeof CARDANO_KIT_ERROR_CODES)[keyof typeof CARDANO_KIT_ERROR_CODES];

export const cardanoCertificateSchema = z.strictObject({
    type: z.enum(PROTO.CardanoCertificateType),
    path: z.string().min(1),
    pool: z.string().min(1).optional(),
    dRep: z
        .strictObject({
            type: z.enum(PROTO.CardanoDRepType),
            keyHash: z.string().optional(),
            scriptHash: z.string().optional(),
        })
        .optional(),
});

export type CardanoCertificate = z.infer<typeof cardanoCertificateSchema>;

export const cardanoWithdrawalSchema = z.strictObject({
    amount: stakingAmountSchema,
    path: z.string().min(1),
    stakeAddress: z.string().min(1),
});

export type CardanoWithdrawal = z.infer<typeof cardanoWithdrawalSchema>;

export const cardanoPlanInputsSchema = z.strictObject({
    certificates: z.array(cardanoCertificateSchema).readonly(),
    withdrawals: z.array(cardanoWithdrawalSchema).readonly(),
});

export type CardanoPlanInputs = z.infer<typeof cardanoPlanInputsSchema>;

const cardanoPlanOutputSchema = z.looseObject({
    amount: stakingAmountSchema,
    address: z.string().min(1).optional(),
    addressParameters: z.looseObject({ path: z.string().min(1) }).optional(),
});

export type CardanoPlanOutput = z.infer<typeof cardanoPlanOutputSchema>;

export const cardanoComposedPlanSchema = z.strictObject({
    fee: stakingAmountSchema,
    totalSpent: stakingAmountSchema,
    inputs: z
        .array(
            z.strictObject({
                path: z.string().min(1),
                prev_hash: z.string().min(1),
                prev_index: z.number().int().nonnegative(),
            }),
        )
        .readonly(),
    outputs: z.array(cardanoPlanOutputSchema).readonly(),
});

export type CardanoComposedPlan = z.infer<typeof cardanoComposedPlanSchema>;

export const cardanoUnsignedTxSchema = z.strictObject({
    inputs: cardanoPlanInputsSchema,
    plan: cardanoComposedPlanSchema,
    blockHeight: z.number().int().nonnegative().nullable(),
});

export type CardanoUnsignedTx = z.infer<typeof cardanoUnsignedTxSchema>;

export const parseCardanoUnsignedTx = (unsignedTx: unknown): CardanoUnsignedTx =>
    cardanoUnsignedTxSchema.parse(unsignedTx);
