import type { AccountTransaction } from '@trezor/connect-common';

export type EvmNonceTransaction = Pick<AccountTransaction, 'blockHeight' | 'ethereumSpecific'>;

export type EvmNonceInfo = {
    confirmedNonce: number;
    nextNonce: number;
    pendingNonces: number[];
    confirmedNonces: number[];
};

export const isEvmTransactionSignedByDescriptor = (
    details: AccountTransaction['details'] | undefined,
    descriptor: string,
): boolean =>
    !!details?.vin?.some(
        vin =>
            vin.isAccountOwned ||
            vin.addresses?.some(address => address.toLowerCase() === descriptor.toLowerCase()),
    );

const isPendingEvmTransaction = ({ blockHeight }: EvmNonceTransaction): boolean =>
    !blockHeight || blockHeight < 0;

const getNonce = ({ ethereumSpecific }: EvmNonceTransaction): number | undefined =>
    ethereumSpecific?.nonce;

const isNonce = (nonce: number | undefined): nonce is number => typeof nonce === 'number';

export const getEvmNonceSets = (ownTransactions: readonly EvmNonceTransaction[]) => {
    const confirmedNonces = new Set(
        ownTransactions
            .filter(transaction => !isPendingEvmTransaction(transaction))
            .map(getNonce)
            .filter(isNonce),
    );

    const pendingNonceSet = new Set(
        ownTransactions
            .filter(isPendingEvmTransaction)
            .map(getNonce)
            .filter(isNonce)
            .filter(nonce => !confirmedNonces.has(nonce)),
    );

    return { confirmedNonces, pendingNonceSet };
};

export type GetEvmNonceInfoFromOwnTransactionsParams = {
    confirmedNonce: number;
    ownTransactions: readonly EvmNonceTransaction[];
};

export const getEvmNonceInfoFromOwnTransactions = ({
    confirmedNonce,
    ownTransactions,
}: GetEvmNonceInfoFromOwnTransactionsParams): EvmNonceInfo => {
    const { confirmedNonces, pendingNonceSet } = getEvmNonceSets(ownTransactions);

    let nextNonce = confirmedNonce;

    while (pendingNonceSet.has(nextNonce) || confirmedNonces.has(nextNonce)) {
        nextNonce += 1;
    }

    return {
        confirmedNonce,
        nextNonce,
        pendingNonces: [...pendingNonceSet],
        confirmedNonces: [...confirmedNonces],
    };
};
