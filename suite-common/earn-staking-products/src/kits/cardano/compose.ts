import {
    type ComposedStakingStep,
    type StakingAccount,
    StakingAdapterError,
    type StakingCustomFee,
    type StakingFeeLevel,
    type StakingFeeLevels,
    type StakingStepOutput,
} from '@suite-common/earn-staking-common';
import type { PrecomposedTransactionCardano } from '@trezor/connect-common';
import { asCoinSymbol } from '@trezor/connect-common';
import { getAddressParameters, networkConfigBySymbol } from '@trezor/network-cardano-suite-common';
import type { NetworkSymbol } from '@trezor/network-module-types';
import { getOwnValue } from '@trezor/utils';

import {
    CARDANO_KIT_ERROR_CODES,
    type CardanoKitDeps,
    type CardanoPlanInputs,
    type CardanoUnsignedTx,
    cardanoUnsignedTxSchema,
} from './types';

const INSUFFICIENT_BALANCE_ERROR = 'AMOUNT_NOT_ENOUGH_CURRENCY_FEE';
const GENERIC_ERROR_MESSAGE_ID = 'TR_GENERIC_ERROR_TITLE';

export const isCardanoTestnet = (networkSymbol: NetworkSymbol): boolean => {
    const config = getOwnValue(networkConfigBySymbol, networkSymbol);

    if (config === undefined) {
        throw new StakingAdapterError(CARDANO_KIT_ERROR_CODES.unsupportedNetwork);
    }

    return config.testnet;
};

type ChangeAddress = { address: string; transfers: number };

const getUnusedChangeAddress = <TAddress extends ChangeAddress>(
    changeAddresses: readonly TAddress[],
): TAddress | undefined =>
    changeAddresses.find(address => !address.transfers) ?? changeAddresses.at(-1);

export type ComposeCardanoPlanParams = {
    account: StakingAccount;
    inputs: CardanoPlanInputs;
};

export type ComposedCardanoPlan = {
    plan: PrecomposedTransactionCardano;
    blockHeight: number | null;
};

// The coin selection runs in Connect on the live protocol parameters the backend reports; without
// a backend answer Connect falls back to its compiled-in defaults, as legacy did without them.
export const composeCardanoPlan = async (
    { account, inputs }: ComposeCardanoPlanParams,
    deps: CardanoKitDeps,
): Promise<ComposedCardanoPlan> => {
    const changeAddress = getUnusedChangeAddress(account.addresses?.change ?? []);

    if (changeAddress === undefined || account.utxo === undefined) {
        throw new StakingAdapterError(CARDANO_KIT_ERROR_CODES.accountNotReady);
    }

    const info = await deps.getTrezorBlockchain().getInfo({ coin: asCoinSymbol(account.symbol) });

    const response = await deps.getTrezorConnect().cardanoComposeTransaction({
        account: { descriptor: account.descriptor, utxo: account.utxo },
        certificates: [...inputs.certificates],
        withdrawals: [...inputs.withdrawals],
        changeAddress,
        addressParameters: getAddressParameters(account, changeAddress.path),
        testnet: isCardanoTestnet(account.symbol),
        protocolParameters: info.success ? info.payload.cardanoProtocolParameters : undefined,
    });

    if (!response.success) {
        throw new StakingAdapterError(response.error.code ?? CARDANO_KIT_ERROR_CODES.composeFailed);
    }

    const [plan] = response.payload;

    if (plan === undefined) {
        throw new StakingAdapterError(CARDANO_KIT_ERROR_CODES.composeFailed);
    }

    const blockHeight = info.success ? info.payload.blockHeight : null;

    return { plan, blockHeight };
};

const toErrorLevel = (plan: PrecomposedTransactionCardano): StakingFeeLevel => {
    if (plan.type === 'error') {
        const error =
            plan.error === 'UTXO_BALANCE_INSUFFICIENT' ? INSUFFICIENT_BALANCE_ERROR : plan.error;

        return { type: 'error', error, errorMessage: null };
    }

    return {
        type: 'error',
        error: CARDANO_KIT_ERROR_CODES.planNotFinal,
        errorMessage: { id: GENERIC_ERROR_MESSAGE_ID },
    };
};

const toFeeLevels = (
    level: StakingFeeLevel,
    customFee: StakingCustomFee | null,
): StakingFeeLevels => (customFee === null ? { normal: level } : { normal: level, custom: level });

export type ComposeCardanoTransactionParams = ComposeCardanoPlanParams & {
    outputs: readonly StakingStepOutput[];
    customFee: StakingCustomFee | null;
};

export const composeCardanoTransaction = async (
    { account, inputs, outputs, customFee }: ComposeCardanoTransactionParams,
    deps: CardanoKitDeps,
): Promise<ComposedStakingStep> => {
    const { plan, blockHeight } = await composeCardanoPlan({ account, inputs }, deps);

    if (plan.type !== 'final') {
        const feeLevels = toFeeLevels(toErrorLevel(plan), customFee);

        return { feeLevels, outputs, unsignedTx: null, validityMs: null };
    }

    const unsignedTx: CardanoUnsignedTx = cardanoUnsignedTxSchema.parse({
        inputs,
        plan: {
            fee: plan.fee,
            totalSpent: plan.totalSpent,
            inputs: plan.inputs,
            outputs: plan.outputs,
        },
        blockHeight,
    });

    const level: StakingFeeLevel = {
        type: 'final',
        fee: unsignedTx.plan.fee,
        totalSpent: unsignedTx.plan.totalSpent,
        feePerUnit: null,
        feeLimit: null,
        max: null,
        extras: {},
    };

    const feeLevels = toFeeLevels(level, customFee);

    return { feeLevels, outputs, unsignedTx, validityMs: null };
};
