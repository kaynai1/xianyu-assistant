/** These outcomes precede every external write and may be re-evaluated. */
export const RECOVERABLE_AUTOMATION_SKIP_REASONS: readonly string[] = Object.freeze(['rule_disabled', 'not_due_or_capped']);

/**
 * Manual-review reasons that are proven to precede any irreversible coupon send,
 * so an explicit operator retry may safely re-run the full paid auto-delivery flow.
 * Unknown coupon-send / partial-delivery / commit-unknown outcomes are intentionally
 * excluded and remain fail-closed.
 */
export const RECOVERABLE_MANUAL_RETRY_REASONS: readonly string[] = Object.freeze([
  'retry_exhausted',
  'coupon_delivery_item_unavailable',
  'COUPON_SPEC_MISMATCH',
  'coupon_reservation_failed',
  'CONVERSATION_MISSING',
  'no_logistics_requires_auto_confirm',
  'XIANYU_IM_NOT_READY',
]);

export function isRecoverableAutomationSkip(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const value = result as { status?: unknown; reason?: unknown };
  return value.status === 'skipped' && typeof value.reason === 'string'
    && RECOVERABLE_AUTOMATION_SKIP_REASONS.includes(value.reason);
}

export function isRecoverableManualRetryFailure(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const value = result as { status?: unknown; reason?: unknown };
  if (value.status === 'failed' || value.status === 'unknown') return true;
  return value.status === 'manual_review' && typeof value.reason === 'string'
    && RECOVERABLE_MANUAL_RETRY_REASONS.includes(value.reason);
}
