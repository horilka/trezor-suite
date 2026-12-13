import {
    type SignStepParams,
    type SignedStakingStep,
    type StakingAccount,
    StakingAdapterError,
} from '@suite-common/earn-staking-common';
import { asCoinSymbol } from '@trezor/connect-common';
import { type HexString, Verifier } from '@trezor/network-ethereum-suite-common';
import { BigNumber } from '@trezor/utils';

import { UNSTAKE_INTERCHANGES } from './constants';
import { type EverstakePoolDeployment } from './deployments';
import {
    ETHEREUM_EVERSTAKE_POOLED_ERROR_CODES,
    type EthereumEverstakePooledStepPayload,
    type EverstakePool,
    parseEthereumEverstakePooledStepPayload,
} from './types';
import { findEverstakePoolByAccount } from './utils';
import { parseEvmUnsignedTx, signEvmTransaction } from '../../../kits/evm/sign';
import { type EvmKitDeps, type EvmUnsignedTx } from '../../../kits/evm/types';
import { isPositiveStakingAmount } from '../../../utils/stakingAmounts';

const isHexString = (value: string): value is HexString => value.startsWith('0x');

type VerifyEverstakeCalldataParams = {
    payload: EthereumEverstakePooledStepPayload;
    unsignedTx: EvmUnsignedTx;
    deployment: EverstakePoolDeployment;
    sdkSource: string;
};

const getExpectedContract = (
    payload: EthereumEverstakePooledStepPayload,
    deployment: EverstakePoolDeployment,
): string => (payload.kind === 'withdraw' ? deployment.accountingAddress : deployment.poolAddress);

const isCalldataOf = (
    payload: EthereumEverstakePooledStepPayload,
    data: HexString,
    source: bigint,
): boolean => {
    switch (payload.kind) {
        case 'stake':
            return Verifier.evm.everstake.stake(data, { source }).isValid;
        case 'unstake':
            return Verifier.evm.everstake.unstake(data, {
                value: BigInt(payload.amount),
                allowedInterchangeNum: UNSTAKE_INTERCHANGES,
                source,
            }).isValid;
        case 'withdraw':
            return Verifier.evm.everstake.claimWithdrawRequest(data, {}).isValid;
    }
};

// What is about to be signed is what the plan meant: the contract of the operation,
// the calldata of its function with the planned amount, attributed to this app.
export const verifyEverstakeCalldata = ({
    payload,
    unsignedTx,
    deployment,
    sdkSource,
}: VerifyEverstakeCalldataParams): void => {
    const isExpectedContract =
        unsignedTx.to.toLowerCase() === getExpectedContract(payload, deployment).toLowerCase();

    if (
        !isExpectedContract ||
        !isHexString(unsignedTx.data) ||
        !isCalldataOf(payload, unsignedTx.data, BigInt(sdkSource))
    ) {
        throw new StakingAdapterError(ETHEREUM_EVERSTAKE_POOLED_ERROR_CODES.calldataMismatch);
    }
};

const fetchEverstakePool = async (
    account: StakingAccount,
    deps: EvmKitDeps,
): Promise<EverstakePool> => {
    const info = await deps.getTrezorBlockchain().getAccountInfo({
        coin: asCoinSymbol(account.symbol),
        identity: account.deviceState,
        details: 'tokenBalances',
        descriptor: account.descriptor,
    });

    const pool = info.success
        ? findEverstakePoolByAccount({ ...account, misc: info.payload.misc })
        : undefined;

    if (pool === undefined) {
        throw new StakingAdapterError(ETHEREUM_EVERSTAKE_POOLED_ERROR_CODES.poolStateUnavailable);
    }

    return pool;
};

type VerifyEverstakePoolStateParams = {
    payload: EthereumEverstakePooledStepPayload;
    account: StakingAccount;
};

// The pool as it stands right before signing: an unstake must still be covered by the stake,
// a withdrawal must have its request filled in full. A stake has nothing to check.
export const verifyEverstakePoolState = async (
    { payload, account }: VerifyEverstakePoolStateParams,
    deps: EvmKitDeps,
): Promise<void> => {
    if (payload.kind === 'stake') return;

    const pool = await fetchEverstakePool(account, deps);

    if (payload.kind === 'unstake') {
        if (new BigNumber(pool.autocompoundBalance).lt(payload.amount)) {
            throw new StakingAdapterError(ETHEREUM_EVERSTAKE_POOLED_ERROR_CODES.unstakeAboveStaked);
        }

        return;
    }

    if (!isPositiveStakingAmount(pool.withdrawTotalAmount)) {
        throw new StakingAdapterError(ETHEREUM_EVERSTAKE_POOLED_ERROR_CODES.nothingToWithdraw);
    }

    if (!new BigNumber(pool.claimableAmount).eq(pool.withdrawTotalAmount)) {
        throw new StakingAdapterError(
            ETHEREUM_EVERSTAKE_POOLED_ERROR_CODES.withdrawRequestNotFilled,
        );
    }
};

export type SignEthereumEverstakePooledStepParams = SignStepParams & {
    deployment: EverstakePoolDeployment;
    sdkSource: string;
};

export const signEthereumEverstakePooledStep = async (
    params: SignEthereumEverstakePooledStepParams,
    deps: EvmKitDeps,
): Promise<SignedStakingStep> => {
    const payload = parseEthereumEverstakePooledStepPayload(params.step);
    const unsignedTx = parseEvmUnsignedTx(params.composedStep.unsignedTx);

    verifyEverstakeCalldata({
        payload,
        unsignedTx,
        deployment: params.deployment,
        sdkSource: params.sdkSource,
    });

    await verifyEverstakePoolState({ payload, account: params.account }, deps);

    return signEvmTransaction(params, deps);
};
