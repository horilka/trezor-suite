import type { SignStepParams, SignedStakingStep } from '@suite-common/earn-staking-common';

import { signCardanoTransaction } from '../../kits/cardano/sign';
import type { CardanoKitDeps } from '../../kits/cardano/types';

export const signCardanoStep = (
    { account, composedStep, device }: SignStepParams,
    deps: CardanoKitDeps,
): Promise<SignedStakingStep> => signCardanoTransaction({ account, composedStep, device }, deps);
