import { stakingAmountSchema } from '@suite-common/earn-staking-common';
import {
    mockComposedStakingStep,
    mockSignedStakingStep,
    mockStakingPlan,
    mockStakingStep,
} from '@suite-common/earn-staking-common/mocks';
import {
    MOCK_CARDANO_EVERSTAKE_POOL,
    mockCardanoStakingAccount,
} from '@suite-common/wallet-types/mocks';
import type { TrezorBlockchainApi } from '@trezor/blockchain-core';
import { createMockDeps, mock, mockNotExpected } from '@trezor/dependency-injection';
import { CARDANO_ALWAYS_ABSTAIN_DREP_ID } from '@trezor/network-cardano-suite-common';
import { ok } from '@trezor/type-utils';

import { broadcastCardanoStep } from './broadcast';
import type { CardanoStepPayload } from './types';
import { type CardanoKitBlockchainDep, cardanoUnsignedTxSchema } from '../../kits/cardano/types';

const CHANGE_ADDRESS = {
    address: 'addr1q8u30j2rchange',
    path: "m/1852'/1815'/0'/1/0",
    transfers: 0,
    balance: '0',
    sent: '0',
    received: '0',
};

const account = mockCardanoStakingAccount('everstake', {
    addresses: { used: [], unused: [], change: [CHANGE_ADDRESS] },
    utxo: [],
});

const composedStep = mockComposedStakingStep({
    unsignedTx: cardanoUnsignedTxSchema.parse({
        inputs: { certificates: [], withdrawals: [] },
        plan: {
            fee: '171969',
            totalSpent: '171969',
            inputs: [],
            outputs: [{ addressParameters: { path: CHANGE_ADDRESS.path }, amount: '99828031' }],
        },
        blockHeight: null,
    }),
});

const createDeps = () => {
    const blockchain = {
        getInfo: mockNotExpected<TrezorBlockchainApi['getInfo']>('getInfo'),
        pushTransaction: mock<TrezorBlockchainApi['pushTransaction']>(() =>
            Promise.resolve(ok({ txid: 'cardanoTxid' })),
        ),
    };

    return createMockDeps<CardanoKitBlockchainDep>({ getTrezorBlockchain: () => blockchain });
};

const broadcast = (payload: CardanoStepPayload) =>
    broadcastCardanoStep(
        {
            account,
            plan: mockStakingPlan(),
            step: mockStakingStep({ payload }),
            transactions: [],
            productInfo: null,
            composedStep,
            feeLevel: 'normal',
            signedStep: mockSignedStakingStep(),
            isMevProtectionEnabled: true,
        },
        createDeps(),
    );

const delegate: CardanoStepPayload = {
    kind: 'delegate',
    register: true,
    poolId: MOCK_CARDANO_EVERSTAKE_POOL,
    drepId: CARDANO_ALWAYS_ABSTAIN_DREP_ID,
};

describe('broadcastCardanoStep', () => {
    it.each([
        ['a registering delegation', delegate, 'stake_registration'],
        ['a delegation of a registered key', { ...delegate, register: false }, 'stake_delegation'],
        ['a deregistration', { kind: 'deregister' }, 'stake_deregistration'],
        ['a claim', { kind: 'claim' }, 'withdrawal'],
        [
            'a vote',
            { kind: 'vote', drepId: CARDANO_ALWAYS_ABSTAIN_DREP_ID },
            'governance_delegation',
        ],
    ] satisfies [string, CardanoStepPayload, string][])(
        'names the placeholder of %s by its subtype',
        async (_name, payload, subtype) => {
            await expect(broadcast(payload)).resolves.toMatchObject({
                txid: 'cardanoTxid',
                pendingTransaction: {
                    type: 'self',
                    amount: stakingAmountSchema.parse('171969'),
                    cardanoSpecific: { subtype },
                },
            });
        },
    );
});
