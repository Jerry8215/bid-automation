/** Shown instead of Anthropic's raw error when the API account has no credit. */
export const CREDIT_EMPTY = 'Claude API credit is empty. Add credit in Claude Billing, then try again.';

/** While paused with drafts waiting, check for new credit at most this often. */
export const CREDIT_CHECK_MS = 10 * 60_000;

/** Is this Anthropic's "no credit" error? Also recognises the saved text of one. */
export function isCreditError(e) {
  return e?.status === 402 || /credit balance is too low|billing_error|Claude API credit is empty/i.test(String(e?.message ?? e ?? ''));
}
