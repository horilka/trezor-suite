import type { StakingPendingTransaction } from '@suite-common/earn-staking-common';
import type { AccountTransaction } from '@trezor/connect-common';

export const STAKING_PENDING_TRANSACTION_TTL_SECONDS = 15 * 60;

export type PendingAccountTransaction = AccountTransaction & { deadline?: number };

type ToPendingAccountTransactionParams = {
    pendingTransaction: StakingPendingTransaction;
    txid: string;
    blockHeight: number;
    blockTime: number;
    now: number;
};

// A deadline the kit fixed from the chain stands; without one the placeholder lives as long as
// the network takes to mine the TTL, which needs a known block time and a known height: a
// deadline from an unknown height would already be past once the height arrives.
const getDeadline = ({
    pendingTransaction,
    blockHeight,
    blockTime,
}: Omit<ToPendingAccountTransactionParams, 'txid' | 'now'>): number | undefined => {
    if (pendingTransaction.deadline !== undefined) {
        return pendingTransaction.deadline;
    }

    if (blockHeight > 0 && blockTime > 0) {
        return blockHeight + Math.ceil(STAKING_PENDING_TRANSACTION_TTL_SECONDS / blockTime);
    }

    return undefined;
};

export const toPendingAccountTransaction = ({
    pendingTransaction,
    txid,
    blockHeight,
    blockTime,
    now,
}: ToPendingAccountTransactionParams): PendingAccountTransaction => {
    const { deadline: _kitDeadline, ...placeholder } = pendingTransaction;
    const deadline = getDeadline({ pendingTransaction, blockHeight, blockTime });

    const pendingAccountTransaction = {
        ...placeholder,
        txid,
        blockTime: Math.floor(now / 1000),
        blockHeight: undefined,
    } satisfies PendingAccountTransaction;

    if (deadline !== undefined) {
        return { ...pendingAccountTransaction, deadline };
    }

    return pendingAccountTransaction;
};
