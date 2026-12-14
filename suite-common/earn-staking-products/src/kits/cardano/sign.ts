import {
    type ComposedStakingStep,
    type SignedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingSigningDevice,
    getStakingSigningErrorCode,
} from '@suite-common/earn-staking-common';
import {
    getDerivationType,
    getNetworkId,
    getProtocolMagic,
} from '@trezor/network-cardano-suite-common';
import { MessagesSchema as PROTO } from '@trezor/protobuf';

import { composeCardanoPlan, isCardanoTestnet } from './compose';
import { CARDANO_KIT_ERROR_CODES, type CardanoKitDeps, parseCardanoUnsignedTx } from './types';

export type SignCardanoTransactionParams = {
    account: StakingAccount;
    composedStep: ComposedStakingStep;
    device: StakingSigningDevice;
};

export const signCardanoTransaction = async (
    { account, composedStep, device }: SignCardanoTransactionParams,
    deps: CardanoKitDeps,
): Promise<SignedStakingStep> => {
    const { inputs } = parseCardanoUnsignedTx(composedStep.unsignedTx);
    const { plan } = await composeCardanoPlan({ account, inputs }, deps);

    if (plan.type === 'error') {
        throw new StakingAdapterError(plan.error);
    }

    if (plan.type === 'nonfinal') {
        throw new StakingAdapterError(CARDANO_KIT_ERROR_CODES.planNotFinal);
    }

    const { certificates, withdrawals } = inputs;

    const signed = await deps.getTrezorConnect().cardanoSignTransaction({
        signingMode: PROTO.CardanoTxSigningMode.ORDINARY_TRANSACTION,
        device,
        inputs: plan.inputs,
        outputs: plan.outputs,
        unsignedTx: plan.unsignedTx,
        testnet: isCardanoTestnet(account.symbol),
        fee: plan.fee,
        protocolMagic: getProtocolMagic(account.symbol),
        networkId: getNetworkId(),
        derivationType: getDerivationType(account.accountType),
        tagCborSets: true,
        ttl: plan.ttl?.toString(),
        ...(certificates.length > 0 ? { certificates: [...certificates] } : {}),
        ...(withdrawals.length > 0 ? { withdrawals: [...withdrawals] } : {}),
    });

    if (!signed.success) {
        throw new StakingAdapterError(
            getStakingSigningErrorCode({ error: signed.error.message, code: signed.error.code }),
        );
    }

    return { serializedTx: signed.payload.serializedTx, details: null };
};
