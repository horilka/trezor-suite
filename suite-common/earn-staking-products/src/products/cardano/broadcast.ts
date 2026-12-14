import type {
    BroadcastStepParams,
    StakingBroadcastResult,
} from '@suite-common/earn-staking-common';
import { exhaustive } from '@trezor/type-utils';

import { type CardanoStepPayload, parseCardanoStepPayload } from './types';
import {
    type CardanoStakingSubtype,
    broadcastCardanoTransaction,
} from '../../kits/cardano/broadcast';
import type { CardanoKitBlockchainDep } from '../../kits/cardano/types';

const getCardanoStakingSubtype = (payload: CardanoStepPayload): CardanoStakingSubtype => {
    switch (payload.kind) {
        case 'delegate':
            return payload.register ? 'stake_registration' : 'stake_delegation';
        case 'deregister':
            return 'stake_deregistration';
        case 'claim':
            return 'withdrawal';
        case 'vote':
            return 'governance_delegation';
        default:
            return exhaustive(payload);
    }
};

export const broadcastCardanoStep = (
    { account, step, composedStep, signedStep, isMevProtectionEnabled }: BroadcastStepParams,
    deps: CardanoKitBlockchainDep,
): Promise<StakingBroadcastResult> =>
    broadcastCardanoTransaction(
        {
            account,
            composedStep,
            signedStep,
            isMevProtectionEnabled,
            subtype: getCardanoStakingSubtype(parseCardanoStepPayload(step)),
        },
        deps,
    );
