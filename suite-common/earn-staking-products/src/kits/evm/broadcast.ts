import {
    type ComposedStakingStep,
    type SignedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingBroadcastResult,
    type StakingFeeLevelLabel,
    type StakingPendingTransaction,
} from '@suite-common/earn-staking-common';
import { asCoinSymbol } from '@trezor/connect-common';
import { ensureHexPrefix, fromGwei } from '@trezor/network-ethereum-suite-common';

import { getEvmSigningFeeLevel, parseEvmUnsignedTx } from './sign';
import { EVM_KIT_ERROR_CODES, type EvmKitBlockchainDep } from './types';

export type BroadcastEvmTransactionParams = {
    account: StakingAccount;
    composedStep: ComposedStakingStep;
    feeLevel: StakingFeeLevelLabel;
    signedStep: SignedStakingStep;
    isMevProtectionEnabled: boolean;
};

type ToEvmPendingTransactionParams = Pick<
    BroadcastEvmTransactionParams,
    'account' | 'composedStep' | 'feeLevel' | 'signedStep'
>;

const toEvmPendingTransaction = ({
    account,
    composedStep,
    feeLevel,
    signedStep,
}: ToEvmPendingTransactionParams): StakingPendingTransaction => {
    const unsignedTx = parseEvmUnsignedTx(composedStep.unsignedTx);
    const level = getEvmSigningFeeLevel(composedStep, feeLevel);

    if (signedStep.details?.kind !== 'ethereum') {
        throw new StakingAdapterError(EVM_KIT_ERROR_CODES.nonceUnavailable);
    }

    const { maxFeePerGas, maxPriorityFeePerGas } = level.extras;

    return {
        type: 'sent',
        amount: unsignedTx.value,
        fee: level.fee,
        targets: [{ n: 0, addresses: [unsignedTx.to], isAddress: true, amount: unsignedTx.value }],
        tokens: [],
        internalTransfers: [],
        ethereumSpecific: {
            status: -1,
            nonce: parseInt(signedStep.details.nonce, 10),
            gasLimit: parseInt(level.feeLimit ?? unsignedTx.gasLimit, 10),
            ...(maxFeePerGas === undefined
                ? {
                      gasPrice: fromGwei(level.feePerUnit).toWei(),
                      maxFeePerGas: undefined,
                      maxPriorityFeePerGas: undefined,
                  }
                : {
                      gasPrice: undefined,
                      maxFeePerGas: fromGwei(maxFeePerGas).toWei(),
                      maxPriorityFeePerGas: fromGwei(maxPriorityFeePerGas ?? '0').toWei(),
                  }),
            data: ensureHexPrefix(unsignedTx.data),
        },
        details: {
            vin: [
                {
                    n: 0,
                    addresses: [account.descriptor],
                    isAddress: true,
                    isOwn: true,
                    isAccountOwned: true,
                },
            ],
            vout: [{ value: unsignedTx.value, n: 0, addresses: [unsignedTx.to], isAddress: true }],
            size: 0,
            totalInput: '0',
            totalOutput: unsignedTx.value,
        },
    };
};

export const broadcastEvmTransaction = async (
    params: BroadcastEvmTransactionParams,
    deps: EvmKitBlockchainDep,
): Promise<StakingBroadcastResult> => {
    // Built first: a placeholder that cannot be built must not fail a step after its push.
    const pendingTransaction = toEvmPendingTransaction(params);

    const pushed = await deps.getTrezorBlockchain().pushTransaction({
        tx: params.signedStep.serializedTx,
        coin: asCoinSymbol(params.account.symbol),
        identity: params.account.deviceState,
        disableAlternativeRPC: !params.isMevProtectionEnabled,
    });

    if (!pushed.success) {
        throw new StakingAdapterError(pushed.error.code);
    }

    return { txid: pushed.payload.txid, pendingTransaction };
};
