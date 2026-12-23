export const HISTORICAL_MESSAGE_IGNORED = 'HISTORICAL_MESSAGE_IGNORED';
export const DEFAULT_AUTO_REPLY_MAX_MESSAGE_AGE_SECONDS = 600;
export const DEFAULT_AUTO_REPLY_MAX_MESSAGE_AGE_MS = DEFAULT_AUTO_REPLY_MAX_MESSAGE_AGE_SECONDS * 1_000;

export interface EvaluateInboundMessageRecencyInput {
  timestamp?: string;
  riskFlags?: readonly string[];
  maxAgeMs?: number;
  nowMs?: number;
  /**
   * History recovery cannot trust fallback `receivedAt` timestamps because a
   * historical message missing a platform timestamp would otherwise appear fresh.
   */
  requireTrustedTimestamp?: boolean;
}

export interface InboundMessageRecencyResult {
  recent: boolean;
  reason?: typeof HISTORICAL_MESSAGE_IGNORED;
  ageMs?: number;
  maxAgeMs: number;
  timestampInvalid?: boolean;
}

export function resolveAutoReplyMaxMessageAgeSeconds(value: string | undefined): number {
  if (value === undefined || !value.trim()) return DEFAULT_AUTO_REPLY_MAX_MESSAGE_AGE_SECONDS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_AUTO_REPLY_MAX_MESSAGE_AGE_SECONDS;
  return Math.min(86_400, Math.max(10, Math.trunc(parsed)));
}

/**
 * Fail-closed recency gate ensuring seller auto-reply only answers recent
 * inbound buyer messages and never replies to historical chat backlog.
 */
export function evaluateInboundMessageRecency(input: EvaluateInboundMessageRecencyInput): InboundMessageRecencyResult {
  const maxAgeMs = typeof input.maxAgeMs === 'number' && Number.isFinite(input.maxAgeMs) && input.maxAgeMs > 0
    ? input.maxAgeMs
    : DEFAULT_AUTO_REPLY_MAX_MESSAGE_AGE_MS;
  if (input.requireTrustedTimestamp && input.riskFlags?.includes('source_timestamp_invalid')) {
    return { recent: false, reason: HISTORICAL_MESSAGE_IGNORED, maxAgeMs, timestampInvalid: true };
  }
  const parsedMs = input.timestamp ? Date.parse(input.timestamp) : Number.NaN;
  if (!Number.isFinite(parsedMs)) {
    return { recent: false, reason: HISTORICAL_MESSAGE_IGNORED, maxAgeMs, timestampInvalid: true };
  }
  const nowMs = input.nowMs ?? Date.now();
  const ageMs = nowMs - parsedMs;
  if (ageMs > maxAgeMs) {
    return { recent: false, reason: HISTORICAL_MESSAGE_IGNORED, ageMs, maxAgeMs };
  }
  return { recent: true, ageMs: Math.max(0, ageMs), maxAgeMs };
}
