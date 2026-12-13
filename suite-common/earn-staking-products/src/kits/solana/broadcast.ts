import {
    type ComposedStakingStep,
    type SignedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingBroadcastResult,
    type StakingPendingTransaction,
} from '@suite-common/earn-staking-common';
import { asCoinSymbol } from '@trezor/connect-common';
import { SOLANA_BLOCKHASH_VALIDITY_BLOCKS } from '@trezor/network-solana/constants';
import { BigNumber } from '@trezor/utils';

import { type SolanaKitBlockchainDep, parseSolanaUnsignedTx } from './types';
import { ZERO_STAKING_AMOUNT, toStakingAmount } from '../../utils/stakingAmounts';

export type SolanaStakeOperation = 'stake' | 'unstake' | 'claim';

export type BroadcastSolanaTransactionParams = {
    account: StakingAccount;
    composedStep: ComposedStakingStep;
    signedStep: SignedStakingStep;
    isMevProtectionEnabled: boolean;
    stakeOperation: SolanaStakeOperation;
};

type ToSolanaPendingTransactionParams = Pick<
    BroadcastSolanaTransactionParams,
    'account' | 'composedStep' | 'stakeOperation'
>;

const toSolanaPendingTransaction = ({
    account,
    composedStep,
    stakeOperation,
}: ToSolanaPendingTransactionParams): StakingPendingTransaction => {
    const { meta } = parseSolanaUnsignedTx(composedStep.unsignedTx);

    return {
        type: 'sent',
        amount:
            stakeOperation === 'stake'
                ? toStakingAmount(new BigNumber(meta.deviceAmountLamports).plus(meta.feeLamports))
                : ZERO_STAKING_AMOUNT,
        fee: meta.feeLamports,
        targets: [],
        tokens: [],
        internalTransfers:
            stakeOperation === 'claim'
                ? [
                      {
                          type: 'recv',
                          from: '',
                          to: account.descriptor,
                          amount: meta.deviceAmountLamports,
                      },
                  ]
                : [],
        solanaSpecific: {
            status: 'pending',
            stakeOperation: { type: stakeOperation, amount: meta.deviceAmountLamports },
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
            vout: [],
            size: 0,
            totalInput: '0',
            totalOutput: '0',
        },
        deadline: meta.lastValidBlockHeight + SOLANA_BLOCKHASH_VALIDITY_BLOCKS,
    };
};

export const broadcastSolanaTransaction = async (
    params: BroadcastSolanaTransactionParams,
    deps: SolanaKitBlockchainDep,
): Promise<StakingBroadcastResult> => {
    // Needs to be called first, because a placeholder that
    // cannot be built must not fail a step after its push.
    const pendingTransaction = toSolanaPendingTransaction(params);

    const pushed = await deps.getTrezorBlockchain().pushTransaction({
        tx: params.signedStep.serializedTx,
        coin: asCoinSymbol(params.account.symbol),
        disableAlternativeRPC: !params.isMevProtectionEnabled,
    });

    if (!pushed.success) {
        throw new StakingAdapterError(pushed.error.code);
    }

    return { txid: pushed.payload.txid, pendingTransaction };
};
