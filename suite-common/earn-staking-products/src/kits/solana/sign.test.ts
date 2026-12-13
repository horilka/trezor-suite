import {
    STAKING_SIGNING_ERROR_CODES,
    StakingAdapterError,
    type StakingSigningDevice,
} from '@suite-common/earn-staking-common';
import {
    mockComposedStakingStep,
    mockStakingAccount,
    mockStakingSigningDevice,
} from '@suite-common/earn-staking-common/mocks';
import type { TrezorBlockchainApi } from '@trezor/blockchain-core';
import type { TrezorConnectCoreMethods } from '@trezor/connect-common';
import { createMockDeps, mock, mockNotExpected } from '@trezor/dependency-injection';
import { asNetworkSymbol } from '@trezor/network-module-types';
import type {
    PrepareStakeSolTxErrorCode,
    PrepareStakeSolTxResponse,
    SolanaTxMeta,
    TransactionShim,
} from '@trezor/network-solana/types';
import { err, ok } from '@trezor/type-utils';

import { signSolanaTransaction } from './sign';
import {
    SOLANA_KIT_ERROR_CODES,
    type SolanaKitDeps,
    type SolanaStakingBuild,
    solanaUnsignedTxSchema,
} from './types';

type SolanaSignTransaction = TrezorConnectCoreMethods['solanaSignTransaction'];

const DESCRIPTOR = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const SIGNATURE = '11'.repeat(64);

const mockConnection = { kind: 'connection' };

// The runtime is reduced to what the kit calls; the builders are the product's.
const mockRuntime = {
    selectSolanaConnection: () => mockConnection,
    address: (value: string) => `address(${value})`,
};

jest.mock('@trezor/network-solana/runtime', () => ({
    __esModule: true,
    default: () => Promise.resolve(mockRuntime),
}));

const account = mockStakingAccount({
    symbol: asNetworkSymbol('sol'),
    descriptor: DESCRIPTOR,
    path: "m/44'/501'/0'/0'",
    misc: {},
});

const device: StakingSigningDevice = mockStakingSigningDevice();

const meta: SolanaTxMeta = {
    deviceAmountLamports: '1002282880',
    feeLamports: '42500',
    rentLamports: '2282880',
    feeIncludingRentLamports: '2325380',
    hasSplitInstruction: false,
    lastValidBlockHeight: 1_000_000,
};

const unsignedTx = solanaUnsignedTxSchema.parse({
    fee: { feePerUnit: '150000', feeLimit: '250000', feePerTx: '42500' },
    meta,
});

const composedStep = mockComposedStakingStep({ unsignedTx, validityMs: 24_000 });

const createTxShim = () => {
    const txShim: TransactionShim = {
        serialize: () => 'signed-transaction',
        serializeMessage: () => 'message',
        addSignature: mock<TransactionShim['addSignature']>(() => undefined),
    };

    return txShim;
};

const createDeps = (
    solanaSignTransaction: SolanaSignTransaction = () =>
        Promise.resolve(ok({ signature: SIGNATURE })),
) => {
    const connect = {
        solanaSignTransaction: mock<SolanaSignTransaction>(solanaSignTransaction),
    };
    const blockchain = {
        getInfo: mock<TrezorBlockchainApi['getInfo']>(() =>
            Promise.resolve(
                ok({
                    url: 'https://sol1.trezor.io/',
                    name: 'Solana',
                    shortcut: 'sol',
                    testnet: false,
                    version: '1',
                    decimals: 9,
                    blockHeight: 1_000_000,
                    blockHash: 'hash',
                    network: 'mainnet-beta',
                }),
            ),
        ),
        estimateFee: mockNotExpected<TrezorBlockchainApi['estimateFee']>('estimateFee'),
        pushTransaction: mockNotExpected<TrezorBlockchainApi['pushTransaction']>('pushTransaction'),
    };

    return {
        ...createMockDeps<SolanaKitDeps>({
            getTrezorConnect: () => connect,
            getTrezorBlockchain: () => blockchain,
        }),
        connect,
    };
};

const buildFailure = (errorCode: PrepareStakeSolTxErrorCode): PrepareStakeSolTxResponse => ({
    success: false,
    errorCode,
    errorMessage: 'refused',
});

const sign = (
    build: SolanaStakingBuild = () =>
        Promise.resolve({ success: true, txShim: createTxShim(), solanaTxMeta: meta }),
    deps = createDeps(),
) => signSolanaTransaction({ account, build, composedStep, device, chunkify: true }, deps);

describe('signSolanaTransaction', () => {
    it('rebuilds on the composed budget, signs the message and attaches the signature', async () => {
        const txShim = createTxShim();
        const build = mock<SolanaStakingBuild>(() =>
            Promise.resolve({ success: true, txShim, solanaTxMeta: meta }),
        );
        const deps = createDeps();

        await expect(sign(build, deps)).resolves.toEqual({
            serializedTx: 'signed-transaction',
            details: null,
        });

        expect(build).toHaveBeenCalledWith({
            runtime: mockRuntime,
            connection: mockConnection,
            estimatedFee: unsignedTx.fee,
        });
        expect(deps.connect.solanaSignTransaction).toHaveBeenCalledWith({
            device,
            path: account.path,
            serializedTx: 'message',
            chunkify: true,
        });
        expect(txShim.addSignature).toHaveBeenCalledWith(`address(${DESCRIPTOR})`, SIGNATURE);
    });

    it('refuses a rebuild the chain state refuses with its code', async () => {
        await expect(
            sign(() => Promise.resolve(buildFailure('INSUFFICIENT_ACTIVE_STAKE'))),
        ).rejects.toThrow(new StakingAdapterError('INSUFFICIENT_ACTIVE_STAKE'));
    });

    it('refuses a rebuild that fails for another reason', async () => {
        await expect(sign(() => Promise.resolve(buildFailure('UNKNOWN')))).rejects.toThrow(
            new StakingAdapterError(SOLANA_KIT_ERROR_CODES.buildFailed),
        );
    });

    it.each([
        {
            failure: { code: 'Failure_ActionCancelled', message: 'Cancelled' },
            code: 'signing-cancelled',
        },
        { failure: { code: 'Method_Interrupted', message: 'tx-timeout' }, code: 'signing-expired' },
        { failure: { code: 'Failure_UnknownCode', message: 'boom' }, code: 'Failure_UnknownCode' },
    ] as const)('maps a device failure $failure.message to $code', async ({ failure, code }) => {
        const deps = createDeps(() => Promise.resolve(err(failure)));

        await expect(sign(undefined, deps)).rejects.toThrow(new StakingAdapterError(code));
    });

    it('names the cancelled and expired codes the engine reads', () => {
        expect(STAKING_SIGNING_ERROR_CODES).toMatchObject({
            cancelled: 'signing-cancelled',
            expired: 'signing-expired',
        });
    });
});
