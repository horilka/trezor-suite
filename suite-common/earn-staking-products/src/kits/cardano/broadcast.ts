import {
    type ComposedStakingStep,
    type SignedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingBroadcastResult,
    type StakingPendingTransaction,
} from '@suite-common/earn-staking-common';
import { type AccountTransaction, asCoinSymbol } from '@trezor/connect-common';
import { BigNumber } from '@trezor/utils';

import {
    type CardanoKitBlockchainDep,
    type CardanoPlanOutput,
    parseCardanoUnsignedTx,
} from './types';
import { toStakingAmount } from '../../utils/stakingAmounts';

const CARDANO_BLOCK_TIME_SECONDS = 20;
const PENDING_TRANSACTION_TTL_SECONDS = 15 * 60;

const sumValues = (items: readonly { value: string }[]): string =>
    items.reduce((sum, { value }) => sum.plus(value), new BigNumber(0)).toFixed();

export type CardanoStakingSubtype = NonNullable<
    NonNullable<AccountTransaction['cardanoSpecific']>['subtype']
>;

export type BroadcastCardanoTransactionParams = {
    account: StakingAccount;
    composedStep: ComposedStakingStep;
    signedStep: SignedStakingStep;
    isMevProtectionEnabled: boolean;
    subtype: CardanoStakingSubtype;
};

type VinVout = {
    n: number;
    addresses: string[];
    isAddress: boolean;
    value: string;
    isAccountOwned?: boolean;
};

type ToCardanoPendingTransactionParams = Pick<
    BroadcastCardanoTransactionParams,
    'account' | 'composedStep' | 'subtype'
>;

const toCardanoPendingTransaction = ({
    account,
    composedStep,
    subtype,
}: ToCardanoPendingTransactionParams): StakingPendingTransaction => {
    const { plan, blockHeight } = parseCardanoUnsignedTx(composedStep.unsignedTx);

    const accountAddresses = account.addresses
        ? [...account.addresses.used, ...account.addresses.unused, ...account.addresses.change]
        : [];

    const addressByPath = new Map(accountAddresses.map(({ path, address }) => [path, address]));
    const ownAddresses = new Set(addressByPath.values());
    const changeAddresses = new Set(account.addresses?.change.map(({ address }) => address));

    const utxoByOutpoint = new Map(
        (account.utxo ?? [])
            .filter(utxo => (utxo.cardanoSpecific?.unit ?? 'lovelace') === 'lovelace')
            .map(utxo => [`${utxo.txid}:${utxo.vout}`, utxo]),
    );

    const toVinVout = (n: number, address: string, value: string): VinVout => ({
        n,
        addresses: [address],
        isAddress: true,
        value,
        // Blockfrost leaves the flag out for foreign addresses instead of setting it to false.
        isAccountOwned: ownAddresses.has(address) || undefined,
    });

    const vin = plan.inputs.flatMap((input, n) => {
        const utxo = utxoByOutpoint.get(`${input.prev_hash}:${input.prev_index}`);

        return utxo === undefined ? [] : [toVinVout(n, utxo.address, utxo.amount)];
    });

    const getOutputAddress = (output: CardanoPlanOutput): string | undefined =>
        output.address ?? addressByPath.get(output.addressParameters?.path ?? '');

    const resolvedOutputs = plan.outputs.flatMap((output, n) => {
        const address = getOutputAddress(output);

        return address === undefined ? [] : [toVinVout(n, address, output.amount)];
    });
    const nonChangeOutputs = resolvedOutputs.filter(
        ({ addresses }) => !addresses.some(address => changeAddresses.has(address)),
    );
    const foreignOutputs = nonChangeOutputs.filter(({ isAccountOwned }) => !isAccountOwned);

    const type = foreignOutputs.length === 0 ? 'self' : 'sent';

    const amount =
        type === 'self' ? plan.fee : toStakingAmount(new BigNumber(sumValues(foreignOutputs)));

    const targets = nonChangeOutputs.map(({ value, isAccountOwned, ...target }) => ({
        ...target,
        amount: value,
        isAccountTarget: isAccountOwned,
    }));

    const pendingTransaction = {
        type,
        amount,
        fee: plan.fee,
        targets,
        tokens: [],
        internalTransfers: [],
        cardanoSpecific: { subtype, withdrawal: undefined, deposit: undefined },
        details: {
            vin,
            vout: resolvedOutputs,
            size: 0,
            totalInput: sumValues(vin),
            totalOutput: sumValues(resolvedOutputs),
        },
    } satisfies StakingPendingTransaction;

    if (blockHeight !== null) {
        const deadline =
            blockHeight + Math.ceil(PENDING_TRANSACTION_TTL_SECONDS / CARDANO_BLOCK_TIME_SECONDS);

        return { ...pendingTransaction, deadline };
    }

    return pendingTransaction;
};

export const broadcastCardanoTransaction = async (
    params: BroadcastCardanoTransactionParams,
    deps: CardanoKitBlockchainDep,
): Promise<StakingBroadcastResult> => {
    // Needs to be called first, because a placeholder that
    // cannot be built must not fail a step after its push.
    const pendingTransaction = toCardanoPendingTransaction(params);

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
