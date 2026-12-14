import {
    type PlanOperationParams,
    STAKING_OPERATION_ERROR_CODES,
    StakingAdapterError,
    assertStakingPlan,
} from '@suite-common/earn-staking-common';
import { mockStakingProductInfo } from '@suite-common/earn-staking-common/mocks';
import {
    type CardanoStakingScenario,
    MOCK_CARDANO_EVERSTAKE_OTHER_POOL,
    MOCK_CARDANO_EVERSTAKE_POOL,
    mockCardanoStakingAccount,
} from '@suite-common/wallet-types/mocks';
import {
    CARDANO_ALWAYS_ABSTAIN_DREP_ID,
    CARDANO_ALWAYS_NO_CONFIDENCE_DREP_ID,
} from '@trezor/network-cardano-suite-common';
import { asNetworkSymbol } from '@trezor/network-module-types';

import { CARDANO_EVERSTAKE_DEFAULT_POOL_ID } from './constants';
import { createCardanoEverstakeNativeProductDescriptor } from './everstake-native/descriptor';
import { CARDANO_EVERSTAKE_NATIVE_MESSAGE_SYSTEM_FEATURES } from './messageSystemFeatures';
import { type CardanoDelegationPools, planCardanoOperation } from './plan';
import { CARDANO_PRODUCT_ERROR_CODES } from './types';
import { everstakeProvider } from '../../providers/everstake';

const descriptor = createCardanoEverstakeNativeProductDescriptor({
    networkSymbol: asNetworkSymbol('ada'),
    provider: everstakeProvider,
    messageSystemFeatures: CARDANO_EVERSTAKE_NATIVE_MESSAGE_SYSTEM_FEATURES,
});

const delegationPools: CardanoDelegationPools = {
    poolIds: everstakeProvider.identities[asNetworkSymbol('ada')] ?? [],
    defaultPoolId: CARDANO_EVERSTAKE_DEFAULT_POOL_ID,
};

const everstakeTarget = (address: string, saturation: number) => ({
    address,
    providerId: everstakeProvider.id,
    rate: 2.4,
    saturation,
});

const productInfo = mockStakingProductInfo({
    targets: [
        everstakeTarget(MOCK_CARDANO_EVERSTAKE_POOL, 80),
        everstakeTarget(MOCK_CARDANO_EVERSTAKE_OTHER_POOL, 40),
    ],
});

const plan = (scenario: CardanoStakingScenario, overrides: Partial<PlanOperationParams>) =>
    planCardanoOperation({
        descriptor,
        delegationPools,
        account: mockCardanoStakingAccount(scenario),
        position: null,
        productInfo,
        operation: 'stake',
        amount: null,
        options: {},
        ...overrides,
    });

describe('planCardanoOperation', () => {
    it('registers a new stake key and delegates it to the least saturated pool, voting abstain', async () => {
        const planned = await plan('notDelegated', {});

        assertStakingPlan(planned);
        expect(planned).toEqual({
            productId: descriptor.id,
            operation: 'stake',
            amount: null,
            options: {},
            targets: [{ address: MOCK_CARDANO_EVERSTAKE_OTHER_POOL, providerId: 'everstake' }],
            steps: [
                {
                    id: 'delegate',
                    kind: 'delegate',
                    awaitConfirmation: false,
                    review: 'device-only',
                    payload: {
                        kind: 'delegate',
                        register: true,
                        poolId: MOCK_CARDANO_EVERSTAKE_OTHER_POOL,
                        drepId: CARDANO_ALWAYS_ABSTAIN_DREP_ID,
                    },
                },
            ],
        });
    });

    it('moves a registered key from an outside pool without registering it again', async () => {
        await expect(plan('externalPool', {})).resolves.toMatchObject({
            steps: [{ payload: { register: false, poolId: MOCK_CARDANO_EVERSTAKE_OTHER_POOL } }],
        });
    });

    it('keeps a key on the pool of the product it is already on', async () => {
        await expect(plan('everstake', {})).resolves.toMatchObject({
            targets: [{ address: MOCK_CARDANO_EVERSTAKE_POOL }],
            steps: [{ payload: { register: false, poolId: MOCK_CARDANO_EVERSTAKE_POOL } }],
        });
    });

    it('delegates to the default pool while no product info is cached', async () => {
        await expect(plan('notDelegated', { productInfo: null })).resolves.toMatchObject({
            targets: [{ address: CARDANO_EVERSTAKE_DEFAULT_POOL_ID }],
        });
    });

    it('refuses a stake on a product without pools of its own', async () => {
        await expect(
            planCardanoOperation({
                descriptor,
                delegationPools: null,
                account: mockCardanoStakingAccount('fiveBinaries'),
                position: null,
                productInfo,
                operation: 'stake',
                amount: null,
                options: {},
            }),
        ).rejects.toThrow(new StakingAdapterError(STAKING_OPERATION_ERROR_CODES.notSupported));
    });

    it('votes for the DRep the form chose when delegating', async () => {
        await expect(
            plan('notDelegated', { options: { drep: CARDANO_ALWAYS_NO_CONFIDENCE_DREP_ID } }),
        ).resolves.toMatchObject({
            options: { drep: CARDANO_ALWAYS_NO_CONFIDENCE_DREP_ID },
            steps: [{ payload: { drepId: CARDANO_ALWAYS_NO_CONFIDENCE_DREP_ID } }],
        });
    });

    it('keeps the vote of a key that has one when the form keeps the current one', async () => {
        await expect(plan('fiveBinaries', { options: { drep: 'current' } })).resolves.toMatchObject(
            {
                steps: [{ payload: { register: false, drepId: null } }],
            },
        );
    });

    it('votes abstain when the form keeps a vote the key does not have', async () => {
        await expect(plan('externalPool', { options: { drep: 'current' } })).resolves.toMatchObject(
            {
                steps: [{ payload: { drepId: CARDANO_ALWAYS_ABSTAIN_DREP_ID } }],
            },
        );
    });

    it.each(['not-a-drep', 42])('refuses a delegation voting for the DRep %p', async drep => {
        await expect(plan('notDelegated', { options: { drep } })).rejects.toThrow(
            new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.invalidDrep),
        );
    });

    it('votes for a DRep as one device-only step', async () => {
        const planned = await plan('everstake', {
            operation: 'vote',
            options: { drep: CARDANO_ALWAYS_NO_CONFIDENCE_DREP_ID },
        });

        assertStakingPlan(planned);
        expect(planned).toMatchObject({
            operation: 'vote',
            targets: [],
            steps: [
                {
                    id: 'vote',
                    kind: 'vote',
                    review: 'device-only',
                    payload: { kind: 'vote', drepId: CARDANO_ALWAYS_NO_CONFIDENCE_DREP_ID },
                },
            ],
        });
    });

    it('votes abstain without a choice', async () => {
        await expect(plan('everstake', { operation: 'vote' })).resolves.toMatchObject({
            steps: [{ payload: { kind: 'vote', drepId: CARDANO_ALWAYS_ABSTAIN_DREP_ID } }],
        });
    });

    it('refuses a vote that keeps the current one, since there is nothing to sign', async () => {
        await expect(
            plan('everstake', { operation: 'vote', options: { drep: 'current' } }),
        ).rejects.toThrow(new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.voteUnchanged));
    });

    it('refuses a vote for a DRep it cannot decode', async () => {
        await expect(
            plan('everstake', { operation: 'vote', options: { drep: 'not-a-drep' } }),
        ).rejects.toThrow(new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.invalidDrep));
    });

    it('refuses a vote on a key that is not registered', async () => {
        await expect(plan('notDelegated', { operation: 'vote' })).rejects.toThrow(
            new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.stakeKeyNotRegistered),
        );
    });

    it('deregisters a stake key as one device-only step', async () => {
        await expect(plan('everstake', { operation: 'unstake' })).resolves.toMatchObject({
            operation: 'unstake',
            targets: [],
            steps: [
                {
                    id: 'deregister',
                    kind: 'deregister',
                    review: 'device-only',
                    payload: { kind: 'deregister' },
                },
            ],
        });
    });

    it('withdraws the rewards as one device-only step', async () => {
        await expect(plan('everstake', { operation: 'claim' })).resolves.toMatchObject({
            operation: 'claim',
            targets: [],
            steps: [
                { id: 'claim', kind: 'claim', review: 'device-only', payload: { kind: 'claim' } },
            ],
        });
    });

    it.each(['unstake', 'claim'] as const)(
        'refuses a %s on a key that is not registered',
        async operation => {
            await expect(plan('notDelegated', { operation })).rejects.toThrow(
                new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.stakeKeyNotRegistered),
            );
        },
    );

    it.each(['unstake', 'claim'] as const)(
        'refuses a %s that would withdraw rewards without a DRep',
        async operation => {
            await expect(plan('everstakeMissingDrep', { operation })).rejects.toThrow(
                new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.missingDrep),
            );
        },
    );

    it('deregisters a key without rewards whatever its DRep', async () => {
        await expect(plan('everstakeNoRewards', { operation: 'unstake' })).resolves.toMatchObject({
            steps: [{ id: 'deregister' }],
        });
    });

    it('refuses a claim without rewards', async () => {
        await expect(plan('everstakeNoRewards', { operation: 'claim' })).rejects.toThrow(
            new StakingAdapterError(CARDANO_PRODUCT_ERROR_CODES.nothingToClaim),
        );
    });

    it.each(['withdraw', 'redelegate'] as const)('refuses a %s', async operation => {
        await expect(plan('everstake', { operation })).rejects.toThrow(
            new StakingAdapterError(STAKING_OPERATION_ERROR_CODES.notSupported),
        );
    });
});
