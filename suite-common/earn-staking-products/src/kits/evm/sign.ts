import {
    type ComposedStakingStep,
    type SignStepParams,
    type SignedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingFeeLevelLabel,
    type StakingFinalFeeLevel,
    type StakingSigningDevice,
    type StakingTransaction,
    getStakingSigningErrorCode,
} from '@suite-common/earn-staking-common';
import { asCoinSymbol } from '@trezor/connect-common';
import {
    getEvmNonceInfoFromOwnTransactions,
    isEvmTransactionSignedByDescriptor,
    toEvmSignTransaction,
} from '@trezor/network-ethereum-suite-common';
import { z } from '@trezor/zod';

import {
    EVM_KIT_ERROR_CODES,
    type EvmKitDeps,
    type EvmUnsignedTx,
    evmUnsignedTxSchema,
} from './types';

export type SignEvmTransactionParams = {
    account: StakingAccount;
    transactions: readonly StakingTransaction[];
    composedStep: ComposedStakingStep;
    feeLevel: StakingFeeLevelLabel;
    device: StakingSigningDevice;
    chunkify: boolean;
    reportDetails: SignStepParams['reportDetails'];
};

const confirmedNonceSchema = z.object({
    misc: z.object({ confirmedNonce: z.string().regex(/^\d+$/) }),
});

type ResolveEvmNonceParams = Pick<SignEvmTransactionParams, 'account' | 'transactions'>;

const resolveEvmNonce = async (
    { account, transactions }: ResolveEvmNonceParams,
    deps: EvmKitDeps,
): Promise<string> => {
    const info = await deps.getTrezorBlockchain().getAccountInfo({
        coin: asCoinSymbol(account.symbol),
        descriptor: account.descriptor,
        identity: account.deviceState,
        details: 'basic',
        confirmedNonce: true,
    });

    const confirmedNonce = info.success ? confirmedNonceSchema.safeParse(info.payload) : null;

    if (!confirmedNonce?.success) {
        throw new StakingAdapterError(EVM_KIT_ERROR_CODES.nonceUnavailable);
    }

    const ownTransactions = transactions.filter(transaction =>
        isEvmTransactionSignedByDescriptor(transaction.details, account.descriptor),
    );

    const { nextNonce } = getEvmNonceInfoFromOwnTransactions({
        confirmedNonce: parseInt(confirmedNonce.data.misc.confirmedNonce, 10),
        ownTransactions,
    });

    return nextNonce.toString();
};

export type EvmSigningFeeLevel = StakingFinalFeeLevel & { feePerUnit: string };

export const getEvmSigningFeeLevel = (
    composedStep: ComposedStakingStep,
    feeLevel: StakingFeeLevelLabel,
): EvmSigningFeeLevel => {
    const level = composedStep.feeLevels[feeLevel];

    if (level?.type !== 'final' || level.feePerUnit === null) {
        throw new StakingAdapterError(EVM_KIT_ERROR_CODES.feeLevelUnavailable);
    }

    return { ...level, feePerUnit: level.feePerUnit };
};

export const parseEvmUnsignedTx = (unsignedTx: unknown): EvmUnsignedTx =>
    evmUnsignedTxSchema.parse(unsignedTx);

export const signEvmTransaction = async (
    {
        account,
        transactions,
        composedStep,
        feeLevel,
        device,
        chunkify,
        reportDetails,
    }: SignEvmTransactionParams,
    deps: EvmKitDeps,
): Promise<SignedStakingStep> => {
    const unsignedTx = parseEvmUnsignedTx(composedStep.unsignedTx);
    const level = getEvmSigningFeeLevel(composedStep, feeLevel);
    const nonce = await resolveEvmNonce({ account, transactions }, deps);
    const details = { kind: 'ethereum', nonce } as const;

    // The review shows the nonce while the device prompts for it.
    reportDetails(details);

    const signed = await deps.getTrezorConnect().ethereumSignTransaction({
        device,
        path: account.path,
        transaction: toEvmSignTransaction({
            to: unsignedTx.to,
            value: unsignedTx.value,
            data: unsignedTx.data,
            gasLimit: level.feeLimit ?? unsignedTx.gasLimit,
            nonce,
            chainId: unsignedTx.chainId,
            fee: {
                feePerUnit: level.feePerUnit,
                maxFeePerGas: level.extras.maxFeePerGas,
                maxPriorityFeePerGas: level.extras.maxPriorityFeePerGas,
            },
        }),
        chunkify,
    });

    if (!signed.success) {
        throw new StakingAdapterError(
            getStakingSigningErrorCode({ error: signed.error.message, code: signed.error.code }),
        );
    }

    return {
        serializedTx: signed.payload.serializedTx,
        details,
    };
};
