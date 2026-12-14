import {
    STAKING_SIGNING_ERROR_CODES,
    StakingAdapterError,
    stakingAmountSchema,
} from '@suite-common/earn-staking-common';
import {
    mockComposedStakingStep,
    mockStakingAccount,
    mockStakingSigningDevice,
} from '@suite-common/earn-staking-common/mocks';
import type { TrezorBlockchainApi } from '@trezor/blockchain-core';
import type {
    ERRORS,
    PrecomposedTransactionFinalCardano,
    TrezorConnectCoreMethods,
} from '@trezor/connect-common';
import { createMockDeps, mock, mockNotExpected } from '@trezor/dependency-injection';
import { asNetworkSymbol } from '@trezor/network-module-types';
import { MessagesSchema as PROTO } from '@trezor/protobuf';
import { err, ok } from '@trezor/type-utils';

import { signCardanoTransaction } from './sign';
import {
    CARDANO_KIT_ERROR_CODES,
    type CardanoKitDeps,
    type CardanoPlanInputs,
    cardanoUnsignedTxSchema,
} from './types';

type CardanoComposeTransaction = TrezorConnectCoreMethods['cardanoComposeTransaction'];
type CardanoSignTransaction = TrezorConnectCoreMethods['cardanoSignTransaction'];
// The Connect sign is overloaded, which the typed mock helper cannot represent; the implementation
// takes the extended overload the kit calls.
type SignCardanoTransactionImpl = (
    params: Parameters<CardanoSignTransaction>[0],
) => ReturnType<CardanoSignTransaction>;

const DESCRIPTOR = 'ec8fdf616242f430855ad7477acda53395eb30c295f5a7ef038712578877375b';
const STAKING_PATH = "m/1852'/1815'/0'/2/0";
const CHANGE_ADDRESS = {
    address: 'addr1q8u30j2rchange',
    path: "m/1852'/1815'/0'/1/0",
    transfers: 0,
    balance: '0',
    sent: '0',
    received: '0',
};
const UTXO = {
    txid: '48df2ef4a46c6df38818273d5d63b3b8251c3c3d032954763fdf1fa5f90a17a8',
    vout: 1,
    amount: '88858306',
    blockHeight: 12_783_742,
    address: 'addr1q9xzs0ptused',
    path: "m/1852'/1815'/0'/0/0",
    confirmations: 1,
    cardanoSpecific: { unit: 'lovelace' },
};
const SERIALIZED_TX = '84a4signed';

const account = mockStakingAccount({
    symbol: asNetworkSymbol('ada'),
    descriptor: DESCRIPTOR,
    path: "m/1852'/1815'/0'",
    index: 0,
    accountType: 'normal',
    addresses: { used: [], unused: [], change: [CHANGE_ADDRESS] },
    utxo: [UTXO],
    misc: {},
});

const device = mockStakingSigningDevice();

const inputs: CardanoPlanInputs = {
    certificates: [{ type: PROTO.CardanoCertificateType.STAKE_DEREGISTRATION, path: STAKING_PATH }],
    withdrawals: [
        {
            amount: stakingAmountSchema.parse('5250000'),
            path: STAKING_PATH,
            stakeAddress: 'stake1u9ylzsgx',
        },
    ],
};

const toPlan = (fee: string): PrecomposedTransactionFinalCardano => ({
    type: 'final',
    fee,
    feePerByte: '0',
    totalSpent: fee,
    bytes: 454,
    ttl: 179_245_631,
    inputs: [{ path: UTXO.path, prev_hash: UTXO.txid, prev_index: UTXO.vout }],
    outputs: [
        {
            addressParameters: {
                addressType: 0,
                path: CHANGE_ADDRESS.path,
                stakingPath: STAKING_PATH,
            },
            amount: '93933301',
        },
    ],
    unsignedTx: { body: `a4${fee}`, hash: '00' },
});

const composedPlan = toPlan('175005');
const replannedPlan = toPlan('175049');

const composedStep = mockComposedStakingStep({
    unsignedTx: cardanoUnsignedTxSchema.parse({
        inputs,
        plan: {
            fee: composedPlan.fee,
            totalSpent: composedPlan.totalSpent,
            inputs: composedPlan.inputs,
            outputs: composedPlan.outputs,
        },
        blockHeight: 12_783_742,
    }),
});

type CreateDepsParams = {
    cardanoComposeTransaction?: CardanoComposeTransaction;
    cardanoSignTransaction?: SignCardanoTransactionImpl;
};

const createDeps = ({
    cardanoComposeTransaction = () => Promise.resolve(ok([replannedPlan])),
    cardanoSignTransaction = () =>
        Promise.resolve(ok({ hash: '00', witnesses: [], serializedTx: SERIALIZED_TX })),
}: CreateDepsParams = {}) => {
    const blockchain = {
        getInfo: mock<TrezorBlockchainApi['getInfo']>(() =>
            Promise.resolve(err({ code: 'Failure_UnknownCode', message: 'offline' })),
        ),
        pushTransaction: mockNotExpected<TrezorBlockchainApi['pushTransaction']>('pushTransaction'),
    };
    const composeTransaction = mock<CardanoComposeTransaction>(cardanoComposeTransaction);
    const signTransaction = jest.fn();
    signTransaction.mockImplementation(cardanoSignTransaction);
    const connect: Pick<
        TrezorConnectCoreMethods,
        'cardanoComposeTransaction' | 'cardanoSignTransaction'
    > = {
        cardanoComposeTransaction: composeTransaction,
        cardanoSignTransaction: signTransaction,
    };

    return {
        ...createMockDeps<CardanoKitDeps>({
            getTrezorBlockchain: () => blockchain,
            getTrezorConnect: () => connect,
        }),
        composeTransaction,
        signTransaction,
    };
};

const sign = (deps = createDeps()) =>
    signCardanoTransaction({ account, composedStep, device }, deps);

describe('signCardanoTransaction', () => {
    it('plans again on the current UTXOs and signs that plan, as legacy did', async () => {
        const deps = createDeps();

        await expect(sign(deps)).resolves.toEqual({ serializedTx: SERIALIZED_TX, details: null });
        expect(deps.composeTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
                certificates: inputs.certificates,
                withdrawals: inputs.withdrawals,
            }),
        );
        expect(deps.signTransaction).toHaveBeenCalledWith({
            signingMode: PROTO.CardanoTxSigningMode.ORDINARY_TRANSACTION,
            device,
            inputs: replannedPlan.inputs,
            outputs: replannedPlan.outputs,
            unsignedTx: replannedPlan.unsignedTx,
            testnet: false,
            fee: replannedPlan.fee,
            protocolMagic: 764_824_073,
            networkId: 1,
            derivationType: PROTO.CardanoDerivationType.ICARUS,
            tagCborSets: true,
            ttl: '179245631',
            certificates: inputs.certificates,
            withdrawals: inputs.withdrawals,
        });
    });

    it('leaves out the certificates and the withdrawals a plan has none of', async () => {
        const deps = createDeps();
        const voteStep = mockComposedStakingStep({
            unsignedTx: {
                ...cardanoUnsignedTxSchema.parse(composedStep.unsignedTx),
                inputs: { certificates: [], withdrawals: [] },
            },
        });

        await signCardanoTransaction({ account, composedStep: voteStep, device }, deps);

        const [params] = deps.signTransaction.mock.calls[0] ?? [];

        expect(params).not.toHaveProperty('certificates');
        expect(params).not.toHaveProperty('withdrawals');
    });

    it('refuses a plan the UTXOs of this moment no longer cover', async () => {
        const deps = createDeps({
            cardanoComposeTransaction: () =>
                Promise.resolve(ok([{ type: 'error', error: 'UTXO_BALANCE_INSUFFICIENT' }])),
        });

        await expect(sign(deps)).rejects.toThrow(
            new StakingAdapterError('UTXO_BALANCE_INSUFFICIENT'),
        );
        expect(deps.signTransaction).not.toHaveBeenCalled();
    });

    it('refuses a plan that is not final', async () => {
        const deps = createDeps({
            cardanoComposeTransaction: () =>
                Promise.resolve(
                    ok([
                        { type: 'nonfinal', fee: '1', feePerByte: '0', totalSpent: '1', bytes: 0 },
                    ]),
                ),
        });

        await expect(sign(deps)).rejects.toThrow(
            new StakingAdapterError(CARDANO_KIT_ERROR_CODES.planNotFinal),
        );
    });

    const signingFailures: [string, ERRORS.SerializedError, string][] = [
        [
            'a cancelled signing',
            { code: 'Failure_ActionCancelled', message: 'cancelled' },
            STAKING_SIGNING_ERROR_CODES.cancelled,
        ],
        ['a failed signing', { code: 'Failure_DataError', message: 'data' }, 'Failure_DataError'],
    ];

    it.each(signingFailures)('maps %s to its signing code', async (_name, error, code) => {
        const deps = createDeps({
            cardanoSignTransaction: () => Promise.resolve(err(error)),
        });

        await expect(sign(deps)).rejects.toThrow(new StakingAdapterError(code));
    });

    it('refuses a composed step of another kit', async () => {
        const deps = createDeps();

        await expect(
            signCardanoTransaction(
                { account, composedStep: mockComposedStakingStep(), device },
                deps,
            ),
        ).rejects.toThrow();
        expect(deps.composeTransaction).not.toHaveBeenCalled();
    });
});
