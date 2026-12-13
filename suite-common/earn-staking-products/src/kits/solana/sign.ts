import {
    type ComposedStakingStep,
    type SignedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingSigningDevice,
    getStakingSigningErrorCode,
} from '@suite-common/earn-staking-common';

import { getSolanaBuildFailureCode } from './compose';
import { getSolanaConnection, loadSolanaRuntime } from './connection';
import { type SolanaKitDeps, type SolanaStakingBuild, parseSolanaUnsignedTx } from './types';

export type SignSolanaTransactionParams = {
    account: StakingAccount;
    build: SolanaStakingBuild;
    composedStep: ComposedStakingStep;
    device: StakingSigningDevice;
    chunkify: boolean;
};

export const signSolanaTransaction = async (
    { account, build, composedStep, device, chunkify }: SignSolanaTransactionParams,
    deps: SolanaKitDeps,
): Promise<SignedStakingStep> => {
    const { fee } = parseSolanaUnsignedTx(composedStep.unsignedTx);
    const runtime = await loadSolanaRuntime();
    const connection = await getSolanaConnection({ account, runtime }, deps);

    const built = await build({ runtime, connection, estimatedFee: fee });

    if (!built.success) {
        throw new StakingAdapterError(getSolanaBuildFailureCode(built.errorCode));
    }

    const signed = await deps.getTrezorConnect().solanaSignTransaction({
        device,
        path: account.path,
        serializedTx: built.txShim.serializeMessage(),
        chunkify,
    });

    if (!signed.success) {
        throw new StakingAdapterError(
            getStakingSigningErrorCode({ error: signed.error.message, code: signed.error.code }),
        );
    }

    built.txShim.addSignature(runtime.address(account.descriptor), signed.payload.signature);

    return { serializedTx: built.txShim.serialize(), details: null };
};
