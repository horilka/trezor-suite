import { StakingAdapterError, stakingAmountSchema } from '@suite-common/earn-staking-common';
import {
    mockComposedStakingStep,
    mockSignedStakingStep,
    mockStakingAccount,
} from '@suite-common/earn-staking-common/mocks';
import type { TrezorBlockchainApi } from '@trezor/blockchain-core';
import { createMockDeps, mock, mockNotExpected } from '@trezor/dependency-injection';
import { asNetworkSymbol } from '@trezor/network-module-types';
import { MessagesSchema as PROTO } from '@trezor/protobuf';
import { err, ok } from '@trezor/type-utils';

import { broadcastCardanoTransaction } from './broadcast';
import { type CardanoKitBlockchainDep, cardanoUnsignedTxSchema } from './types';

type PushTransaction = TrezorBlockchainApi['pushTransaction'];

const DESCRIPTOR = 'ec8fdf616242f430855ad7477acda53395eb30c295f5a7ef038712578877375b';
const STAKING_PATH = "m/1852'/1815'/0'/2/0";
const TXID = 'f67d0ba095ab897c388c07f6911a70fb48ab4927652c7def353184eb3a4fe8a5';
const BLOCK_HEIGHT = 12_783_742;
const USED_ADDRESS = {
    address: 'addr1q9xzs0ptused',
    path: "m/1852'/1815'/0'/0/0",
    transfers: 3,
    balance: '100000000',
    sent: '0',
    received: '100000000',
};
const CHANGE_ADDRESS = {
    address: 'addr1q8u30j2rchange',
    path: "m/1852'/1815'/0'/1/0",
    transfers: 0,
    balance: '0',
    sent: '0',
    received: '0',
};
const UTXOS = [
    {
        txid: '48df2ef4a46c6df38818273d5d63b3b8251c3c3d032954763fdf1fa5f90a17a8',
        vout: 1,
        amount: '88858306',
        blockHeight: BLOCK_HEIGHT,
        address: USED_ADDRESS.address,
        path: USED_ADDRESS.path,
        confirmations: 1,
        cardanoSpecific: { unit: 'lovelace' },
    },
    {
        txid: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        vout: 0,
        amount: '11141694',
        blockHeight: BLOCK_HEIGHT,
        address: USED_ADDRESS.address,
        path: USED_ADDRESS.path,
        confirmations: 1,
        cardanoSpecific: { unit: 'lovelace' },
    },
];

const account = mockStakingAccount({
    symbol: asNetworkSymbol('ada'),
    descriptor: DESCRIPTOR,
    path: "m/1852'/1815'/0'",
    index: 0,
    addresses: { used: [USED_ADDRESS], unused: [], change: [CHANGE_ADDRESS] },
    utxo: UTXOS,
    misc: {},
});

const plan = {
    fee: stakingAmountSchema.parse('176281'),
    totalSpent: stakingAmountSchema.parse('2176281'),
    inputs: UTXOS.map(({ path, txid, vout }) => ({ path, prev_hash: txid, prev_index: vout })),
    outputs: [
        {
            addressParameters: {
                addressType: 0,
                path: CHANGE_ADDRESS.path,
                stakingPath: STAKING_PATH,
            },
            amount: stakingAmountSchema.parse('97823719'),
        },
    ],
};

const toComposedStep = (blockHeight: number | null) =>
    mockComposedStakingStep({
        unsignedTx: cardanoUnsignedTxSchema.parse({
            inputs: {
                certificates: [
                    { type: PROTO.CardanoCertificateType.STAKE_REGISTRATION, path: STAKING_PATH },
                ],
                withdrawals: [],
            },
            plan,
            blockHeight,
        }),
    });

const signedStep = mockSignedStakingStep({ serializedTx: '84a4signed' });

const createDeps = (
    pushTransaction: PushTransaction = () => Promise.resolve(ok({ txid: TXID })),
) => {
    const blockchain = {
        getInfo: mockNotExpected<TrezorBlockchainApi['getInfo']>('getInfo'),
        pushTransaction: mock<PushTransaction>(pushTransaction),
    };

    return {
        ...createMockDeps<CardanoKitBlockchainDep>({ getTrezorBlockchain: () => blockchain }),
        blockchain,
    };
};

const broadcast = (
    deps = createDeps(),
    overrides: Partial<Parameters<typeof broadcastCardanoTransaction>[0]> = {},
) =>
    broadcastCardanoTransaction(
        {
            account,
            composedStep: toComposedStep(BLOCK_HEIGHT),
            signedStep,
            isMevProtectionEnabled: true,
            subtype: 'stake_registration',
            ...overrides,
        },
        deps,
    );

describe('broadcastCardanoTransaction', () => {
    it('pushes the signed transaction without an identity, as the legacy push did', async () => {
        const deps = createDeps();

        await expect(broadcast(deps)).resolves.toMatchObject({ txid: TXID });
        expect(deps.blockchain.pushTransaction).toHaveBeenCalledWith({
            tx: signedStep.serializedTx,
            coin: 'ada',
            disableAlternativeRPC: false,
        });
    });

    it('disables the alternative RPC without MEV protection', async () => {
        const deps = createDeps();

        await broadcast(deps, { isMevProtectionEnabled: false });

        expect(deps.blockchain.pushTransaction).toHaveBeenCalledWith(
            expect.objectContaining({ disableAlternativeRPC: true }),
        );
    });

    it('returns the placeholder of a transaction to self as Blockfrost reports one', async () => {
        const vin = UTXOS.map((utxo, n) => ({
            n,
            addresses: [utxo.address],
            isAddress: true,
            value: utxo.amount,
            isAccountOwned: true,
        }));
        const vout = [
            {
                n: 0,
                addresses: [CHANGE_ADDRESS.address],
                isAddress: true,
                value: '97823719',
                isAccountOwned: true,
            },
        ];

        await expect(broadcast()).resolves.toEqual({
            txid: TXID,
            pendingTransaction: {
                type: 'self',
                amount: plan.fee,
                fee: plan.fee,
                targets: [],
                tokens: [],
                internalTransfers: [],
                cardanoSpecific: {
                    subtype: 'stake_registration',
                    withdrawal: undefined,
                    deposit: undefined,
                },
                details: {
                    vin,
                    vout,
                    size: 0,
                    totalInput: '100000000',
                    totalOutput: '97823719',
                },
                deadline: BLOCK_HEIGHT + 45,
            },
        });
    });

    it('dates no deadline when the compose read no chain height', async () => {
        const { pendingTransaction } = await broadcast(createDeps(), {
            composedStep: toComposedStep(null),
        });

        expect(pendingTransaction).not.toHaveProperty('deadline');
    });

    it('names the subtype the broadcast is given', async () => {
        const { pendingTransaction } = await broadcast(createDeps(), {
            subtype: 'governance_delegation',
        });

        expect(pendingTransaction?.cardanoSpecific?.subtype).toBe('governance_delegation');
    });

    it('fails with the code of a refused push', async () => {
        const deps = createDeps(() =>
            Promise.resolve(err({ code: 'Failure_UnknownCode', message: 'rejected' })),
        );

        await expect(broadcast(deps)).rejects.toThrow(
            new StakingAdapterError('Failure_UnknownCode'),
        );
    });

    it('builds the placeholder before the push, so a malformed step never pushes', async () => {
        const deps = createDeps();

        await expect(
            broadcast(deps, { composedStep: mockComposedStakingStep() }),
        ).rejects.toThrow();
        expect(deps.blockchain.pushTransaction).not.toHaveBeenCalled();
    });
});
