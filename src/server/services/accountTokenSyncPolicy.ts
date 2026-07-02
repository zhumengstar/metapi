export const ACCOUNT_TOKEN_SYNC_TIMEOUT_MS = 60_000;

export function formatAccountTokenSyncTimeout(timeoutMs = ACCOUNT_TOKEN_SYNC_TIMEOUT_MS): string {
  return `${Math.max(1, Math.round(timeoutMs / 1000))}s`;
}
