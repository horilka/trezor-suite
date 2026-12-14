import { getCardanoPoolIdHex } from './cardanoPool';

// Everstake's EVE9 pool, as wallet-constants names it in both spellings.
const EVE9_POOL = {
    bech32: 'pool1xflehvzad4wr6rrvf6eea65jst5af0r4k0rh4xvmnqgvkzt3xjt',
    hex: '327f9bb05d6d5c3d0c6c4eb39eea9282e9d4bc75b3c77a999b9810cb',
};

describe('getCardanoPoolIdHex', () => {
    it('decodes a bech32 pool id to the hex of its key hash', () => {
        expect(getCardanoPoolIdHex(EVE9_POOL.bech32)).toBe(EVE9_POOL.hex);
    });

    it('throws on an id that is not bech32', () => {
        expect(() => getCardanoPoolIdHex('not-a-pool-id')).toThrow();
    });
});
