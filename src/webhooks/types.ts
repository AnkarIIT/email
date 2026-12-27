/**
 * Normalized provider webhook events. Whatever the provider sends —
 * Resend's Svix envelopes, SendGrid's event arrays, SES-over-SNS,
 * Postmark's records — it is flattened into this schema so host apps
 * handle bounces once, not four times.
 */

export type EmailEventType = "delivered" | "bounce" | "complaint" | "open" | "click" | "unsubscribed";

export type WebhookProvider = "resend" | "sendgrid" | "ses" | "postmark";

export interface EmailEvent {
  type: EmailEventType;
  email: string;
  provider: WebhookProvider;
  /** Provider message id when available. */
  messageId?: string;
  /** ISO 8601 timestamp per the provider's claim. */
  occurredAt: string;
  /** Bounces only: true = hard bounce (suppression-worthy), false/undefined = soft. */
  hard?: boolean;
  /** Provider-supplied explanation (diagnostic code, complaint type…). */
  reason?: string;
}

/** Options for webhook signature verification, per provider. */
export interface WebhookVerifyOptions {
  /** Resend/Svix signing secret, e.g. "whsec_...". */
  resendSecret?: string;
  /** SendGrid ECDSA public key (PEM, from the dashboard). */
  sendgridPublicKey?: string;
}
