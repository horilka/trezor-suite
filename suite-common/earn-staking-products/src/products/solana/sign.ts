import type { SignStepParams, SignedStakingStep } from '@suite-common/earn-staking-common';

import { createSolanaStepBuild } from './build';
import { parseSolanaStepPayload } from './types';
import { signSolanaTransaction } from '../../kits/solana/sign';
import type { SolanaKitDeps } from '../../kits/solana/types';

export type SignSolanaStepParams = SignStepParams & {
    validator: string;
    sdkSource: string;
};

export const signSolanaStep = (
    { account, step, composedStep, device, chunkify, validator, sdkSource }: SignSolanaStepParams,
    deps: SolanaKitDeps,
): Promise<SignedStakingStep> =>
    signSolanaTransaction(
        {
            account,
            build: createSolanaStepBuild({
                account,
                payload: parseSolanaStepPayload(step),
                validator,
                sdkSource,
            }),
            composedStep,
            device,
            chunkify,
        },
        deps,
    );
