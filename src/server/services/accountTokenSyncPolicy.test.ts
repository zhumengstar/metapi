import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_TOKEN_SYNC_TIMEOUT_MS,
  formatAccountTokenSyncTimeout,
} from './accountTokenSyncPolicy.js';

describe('account token sync policy', () => {
  it('allows slow upstream token operations to run for 60 seconds', () => {
    expect(ACCOUNT_TOKEN_SYNC_TIMEOUT_MS).toBe(60_000);
    expect(formatAccountTokenSyncTimeout()).toBe('60s');
  });

  it('formats custom timeout values for user-facing errors', () => {
    expect(formatAccountTokenSyncTimeout(15_000)).toBe('15s');
    expect(formatAccountTokenSyncTimeout(500)).toBe('1s');
  });
});
