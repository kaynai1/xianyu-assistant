export type AutoReplyAdmissionCode = 'AUTO_REPLY_DISABLED' | 'PRODUCT_AUTO_REPLY_DISABLED' | 'PRODUCT_AUTO_REPLY_BEFORE_ENABLE';

export interface AutoReplyAdmissionInput {
  enabled: boolean;
  messageAt: string;
  /** False only when the linked product exists and its switch is off. Missing products stay eligible. */
  productAutoReplyEnabled?: boolean;
  /** Server time recorded when this product's switch last transitioned to enabled. */
  productAutoReplyEnabledAt?: string;
}

function messageBeforeEnable(messageAt: string, enabledAt: string): boolean {
  const messageTime = Date.parse(messageAt);
  const enabledTime = Date.parse(enabledAt);
  return !Number.isFinite(messageTime) || !Number.isFinite(enabledTime) || messageTime < enabledTime;
}

export function autoReplyAdmissionCode(input: AutoReplyAdmissionInput): AutoReplyAdmissionCode | undefined {
  if (!input.enabled) return 'AUTO_REPLY_DISABLED';
  if (input.productAutoReplyEnabled === false) return 'PRODUCT_AUTO_REPLY_DISABLED';
  if (input.productAutoReplyEnabledAt && messageBeforeEnable(input.messageAt, input.productAutoReplyEnabledAt)) return 'PRODUCT_AUTO_REPLY_BEFORE_ENABLE';
  return undefined;
}

export function assertAutoReplyAdmission(input: Omit<AutoReplyAdmissionInput, 'messageAt'> & { messageAt?: string }): void {
  const messageAt = input.messageAt ?? (input.productAutoReplyEnabledAt ? '1970-01-01T00:00:00.000Z' : new Date().toISOString());
  const code = autoReplyAdmissionCode({ ...input, messageAt });
  if (code) throw new Error(code);
}

export async function assertScopedAutoReplyAdmission(deps: {
  settings: { enabled: boolean };
  getConversation: (adminId: string, conversationId: string) => Promise<{ itemRef?: string } | undefined>;
  getMessage: (adminId: string, conversationId: string, messageId: string) => Promise<{ createdAt: string } | undefined>;
  findProductAutoReplyEnabled: (adminId: string, accountId: string, itemRef: string) => Promise<{ enabled: boolean; enabledAt?: string }>;
}, input: { adminId: string; accountId: string; conversationId?: string; inboundMessageId?: string }): Promise<void> {
  let messageAt: string | undefined;
  let itemRef: string | undefined;
  if (input.conversationId) {
    const conversation = await deps.getConversation(input.adminId, input.conversationId);
    itemRef = conversation?.itemRef;
    if (input.inboundMessageId) messageAt = (await deps.getMessage(input.adminId, input.conversationId, input.inboundMessageId))?.createdAt;
  }
  const productGate = itemRef ? await deps.findProductAutoReplyEnabled(input.adminId, input.accountId, itemRef) : { enabled: true };
  assertAutoReplyAdmission({
    enabled: deps.settings.enabled,
    messageAt,
    productAutoReplyEnabled: productGate.enabled,
    productAutoReplyEnabledAt: productGate.enabledAt,
  });
}

export function resolveProductAutoReplyEnabledAt(current: { enabled: boolean; enabledAt?: string }, nextEnabled: boolean, now: string): string | undefined {
  if (!nextEnabled) return undefined;
  if (!current.enabled) return now;
  return current.enabledAt;
}
