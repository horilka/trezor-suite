import { bech32 } from '@scure/base';

export const getCardanoPoolIdHex = (poolId: string): string => {
    const { bytes } = bech32.decodeToBytes(poolId);

    return Buffer.from(bytes).toString('hex');
};
