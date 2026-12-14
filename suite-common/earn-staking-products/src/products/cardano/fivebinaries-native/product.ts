import type {
    BroadcastStepParams,
    ComposeStepParams,
    GetAmountBoundsParams,
    GetPositionParams,
    PlanOperationParams,
    SignStepParams,
    StakingProductAdapter,
    StakingProductDescriptor,
    StakingProvider,
} from '@suite-common/earn-staking-common';
import type { NetworkSymbol } from '@trezor/network-module-types';

import type { CardanoKitDeps } from '../../../kits/cardano/types';
import { broadcastCardanoStep } from '../broadcast';
import { composeCardanoStep } from '../compose';
import { planCardanoOperation } from '../plan';
import { getCardanoProductPosition } from '../position';
import { CARDANO_UNMANAGED_PRODUCT_INFO } from '../productInfo';
import { signCardanoStep } from '../sign';
import { getCardanoProductTransactions } from '../utils';
import { getCardanoFivebinariesNativeProductAmountBounds } from './amountBounds';
import { createCardanoFivebinariesNativeProductDescriptor } from './descriptor';

export type CardanoFivebinariesNativeProductDeps = CardanoKitDeps;

export type CreateCardanoFivebinariesNativeProductParams = CardanoFivebinariesNativeProductDeps & {
    networkSymbol: NetworkSymbol;
    provider: StakingProvider;
    messageSystemFeatures: StakingProductDescriptor['messageSystemFeatures'];
};

export const createCardanoFivebinariesNativeProduct = ({
    networkSymbol,
    provider,
    messageSystemFeatures,
    ...deps
}: CreateCardanoFivebinariesNativeProductParams): StakingProductAdapter => {
    const poolIds = provider.status === 'retired' ? (provider.identities[networkSymbol] ?? []) : [];

    if (poolIds.length === 0) {
        throw new Error(`${provider.id} has no retired ${networkSymbol} pool`);
    }

    const descriptor = createCardanoFivebinariesNativeProductDescriptor({
        networkSymbol,
        provider,
        messageSystemFeatures,
    });

    const fetchProductInfo = () => Promise.resolve(CARDANO_UNMANAGED_PRODUCT_INFO);

    const getPosition = (params: GetPositionParams) =>
        getCardanoProductPosition({
            ...params,
            descriptor,
            provider,
            ownsPool: poolId => poolId !== null && poolIds.includes(poolId),
            ownsPendingFirstStake: false,
        });

    const getAmountBounds = (params: GetAmountBoundsParams) =>
        getCardanoFivebinariesNativeProductAmountBounds(params);

    // The retired pools take no new delegation: a stake moves the key to the Everstake product.
    const planOperation = (params: PlanOperationParams) =>
        planCardanoOperation({ ...params, descriptor, delegationPools: null });

    const composeStep = (params: ComposeStepParams) => composeCardanoStep(params, deps);

    const signStep = (params: SignStepParams) => signCardanoStep(params, deps);

    const broadcastStep = (params: BroadcastStepParams) => broadcastCardanoStep(params, deps);

    return {
        descriptor,
        fetchProductInfo,
        getPosition,
        getTransactions: getCardanoProductTransactions,
        getAmountBounds,
        planOperation,
        composeStep,
        signStep,
        broadcastStep,
    };
};
