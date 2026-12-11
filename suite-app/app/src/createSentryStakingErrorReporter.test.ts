import { type Scope, captureException, captureMessage, withScope } from '@sentry/core';

import { createSentryStakingErrorReporter } from './createSentryStakingErrorReporter';

const mockScope = { setTags: jest.fn() } as unknown as Scope;

jest.mock('@sentry/core', () => ({
    withScope: jest.fn((callback: (scope: Scope) => void) => callback(mockScope)),
    captureMessage: jest.fn(),
    captureException: jest.fn(),
}));

describe(createSentryStakingErrorReporter.name, () => {
    afterEach(() => {
        jest.clearAllMocks();
    });

    it('captures a message in its own scope with the tags', () => {
        const tags = { 'error.code': 'tron_staking_txid_mismatch', 'error.kind': 'vote' };

        createSentryStakingErrorReporter().captureMessage('Tron txid mismatch', { tags });

        expect(withScope).toHaveBeenCalledTimes(1);
        expect(mockScope.setTags).toHaveBeenCalledWith(tags);
        expect(captureMessage).toHaveBeenCalledWith('Tron txid mismatch', mockScope);
        expect(captureException).not.toHaveBeenCalled();
    });

    it('captures an exception built from the fixed message, in its own scope with the tags', () => {
        const message = 'Failed to report the Tron staking txid.';
        const tags = { 'error.code': 'tron_staking_txid_report_failed' };

        createSentryStakingErrorReporter().captureException(message, { tags });

        expect(mockScope.setTags).toHaveBeenCalledWith(tags);
        expect(captureException).toHaveBeenCalledWith(new Error(message), mockScope);
        expect(captureMessage).not.toHaveBeenCalled();
    });
});
