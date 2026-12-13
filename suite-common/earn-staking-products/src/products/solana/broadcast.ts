import type {
    BroadcastStepParams,
    StakingBroadcastResult,
} from '@suite-common/earn-staking-common';

import { type SolanaStepPayload, parseSolanaStepPayload } from './types';
import { type SolanaStakeOperation, broadcastSolanaTransaction } from '../../kits/solana/broadcast';
import type { SolanaKitBlockchainDep } from '../../kits/solana/types';

const STAKE_OPERATION_BY_STEP_KIND: Record<SolanaStepPayload['kind'], SolanaStakeOperation> = {
    stake: 'stake',
    unstake: 'unstake',
    withdraw: 'claim',
};

export const broadcastSolanaStep = (
    { account, step, composedStep, signedStep, isMevProtectionEnabled }: BroadcastStepParams,
    deps: SolanaKitBlockchainDep,
): Promise<StakingBroadcastResult> =>
    broadcastSolanaTransaction(
        {
            account,
            composedStep,
            signedStep,
            isMevProtectionEnabled,
            stakeOperation: STAKE_OPERATION_BY_STEP_KIND[parseSolanaStepPayload(step).kind],
        },
        deps,
    );
