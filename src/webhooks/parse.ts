import type { EmailEvent, EmailEventType, WebhookProvider } from "./types.js";

/** True when the value is a non-null object (not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/**
 * Parses a provider webhook payload into normalized events.
 * Returns an empty array for recognized-but-actionless payloads
 * (e.g. SES SubscriptionConfirmation — the sidecar confirms those itself).
 * Throws on payloads that make no sense for the named provider.
 */
export function parseWebhookEvents(provider: WebhookProvider, body: unknown): EmailEvent[] {
  switch (provider) {
    case "resend":
      return parseResend(body);
    case "sendgrid":
      return parseSendgrid(body);
    case "ses":
      return parseSes(body);
    case "postmark":
      return parsePostmark(body);
    default: {
      const exhaustive: never = provider;
      throw new Error(`unknown webhook provider: ${String(exhaustive)}`);
    }
  }
}

// -- Resend (Svix envelope: { type: "email.delivered", data: {...} }) ---------

const RESEND_TYPES: Record<string, EmailEventType> = {
  delivered: "delivered",
  bounced: "bounce",
  complained: "complaint",
  opened: "open",
  clicked: "click",
};

function parseResend(body: unknown): EmailEvent[] {
  if (!isRecord(body) || !str(body.type)?.startsWith("email.")) {
    throw new Error("not a Resend webhook payload (missing type \"email.*\")");
  }
  const kind = str(body.type)!.slice("email.".length);
  const type = RESEND_TYPES[kind];
  if (!type) return []; // e.g. email.sent — no subscriber-relevant action

  const data = isRecord(body.data) ? body.data : {};
  const to = Array.isArray(data.to) ? data.to.map(String) : [];
  if (to.length === 0) throw new Error("Resend payload has no recipient in data.to");

  return [
    {
      type,
      email: to[0],
      provider: "resend",
      ...(str(data.message_id) ? { messageId: str(data.message_id) } : {}),
      occurredAt: str(body.created_at) ?? new Date().toISOString(),
      ...(kind === "bounced" ? { hard: false } : {}),
      ...(isRecord(data.bounce) && str(data.bounce.message) ? { reason: str(data.bounce.message) } : {}),
    },
  ];
}

// -- SendGrid (array of flat event objects) -----------------------------------

const SENDGRID_TYPES: Record<string, EmailEventType> = {
  delivered: "delivered",
  bounce: "bounce",
  dropped: "bounce",
  open: "open",
  click: "click",
  spamreport: "complaint",
  unsubscribe: "unsubscribed",
  group_unsubscribe: "unsubscribed",
};

function parseSendgrid(body: unknown): EmailEvent[] {
  if (!Array.isArray(body)) throw new Error("not a SendGrid webhook payload (expected an event array)");
  const events: EmailEvent[] = [];

  for (const raw of body) {
    if (!isRecord(raw)) continue;
    const type = SENDGRID_TYPES[str(raw.event) ?? ""];
    if (!type || !str(raw.email)) continue;
    const timestampSec = num(raw.timestamp);
    events.push({
      type,
      email: str(raw.email)!,
      provider: "sendgrid",
      ...(str(raw.sg_message_id) ? { messageId: str(raw.sg_message_id) } : {}),
      occurredAt: timestampSec ? new Date(timestampSec * 1000).toISOString() : new Date().toISOString(),
      // dropped = provider refused to send (invalid address) → suppression-worthy
      ...(type === "bounce" ? { hard: str(raw.event) === "dropped" || str(raw.type) === "hard" } : {}),
      ...(str(raw.reason) ? { reason: str(raw.reason) } : {}),
    });
  }
  return events;
}

// -- SES (SNS envelope with a JSON-string Message) -----------------------------

const SES_BOUNCE_TYPES: Record<string, { type: EmailEventType; hard?: boolean }> = {
  Permanent: { type: "bounce", hard: true },
  Transient: { type: "bounce", hard: false },
};

function parseSes(body: unknown): EmailEvent[] {
  if (!isRecord(body)) {
    throw new Error("not an SES/SNS webhook payload (expected an object)");
  }
  // Subscription/Unsubscribe confirmations carry no email data by design —
  // the sidecar's signature-verified confirmation path handles them.
  const envelopeType = str(body.Type);
  if (envelopeType && envelopeType !== "Notification") return [];
  if (!str(body.Message)) {
    throw new Error("not an SES/SNS webhook payload (missing Message string)");
  }

  // The SNS envelope wraps the actual SES event as a JSON string in Message.
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(str(body.Message) ?? "{}") as Record<string, unknown>;
  } catch {
    throw new Error("SES/SNS payload has an unparseable Message string");
  }

  const mail = isRecord(message.mail) ? message.mail : {};
  const messageId = str(mail.messageId);
  const occurredAt = str(mail.timestamp) ?? new Date().toISOString();
  const events: EmailEvent[] = [];

  const bounce = isRecord(message.bounce) ? message.bounce : undefined;
  if (bounce && Array.isArray(bounce.bouncedRecipients)) {
    const classification = SES_BOUNCE_TYPES[str(bounce.bounceType) ?? ""] ?? { type: "bounce" as const, hard: false };
    for (const r of bounce.bouncedRecipients) {
      if (!isRecord(r) || !str(r.emailAddress)) continue;
      events.push({
        type: classification.type,
        email: str(r.emailAddress)!,
        provider: "ses",
        ...(messageId ? { messageId } : {}),
        occurredAt: str(bounce.bouncedAt) ?? occurredAt,
        ...(classification.hard !== undefined ? { hard: classification.hard } : {}),
        ...(str(r.diagnosticCode) ? { reason: str(r.diagnosticCode) } : {}),
      });
    }
  }

  const complaint = isRecord(message.complaint) ? message.complaint : undefined;
  if (complaint && Array.isArray(complaint.complainedRecipients)) {
    for (const r of complaint.complainedRecipients) {
      if (!isRecord(r) || !str(r.emailAddress)) continue;
      events.push({
        type: "complaint",
        email: str(r.emailAddress)!,
        provider: "ses",
        ...(messageId ? { messageId } : {}),
        occurredAt: str(complaint.timestamp) ?? occurredAt,
        ...(str(complaint.complaintType) ? { reason: str(complaint.complaintType) } : {}),
      });
    }
  }

  const delivery = isRecord(message.delivery) ? message.delivery : undefined;
  if (delivery && Array.isArray(delivery.recipients)) {
    for (const email of delivery.recipients) {
      if (typeof email !== "string") continue;
      events.push({
        type: "delivered",
        email,
        provider: "ses",
        ...(messageId ? { messageId } : {}),
        occurredAt: str(delivery.timestamp) ?? occurredAt,
      });
    }
  }

  return events;
}

// -- Postmark (single record object) -------------------------------------------

const POSTMARK_TYPES: Record<string, EmailEventType> = {
  Bounce: "bounce",
  SpamComplaint: "complaint",
  Delivery: "delivered",
  Open: "open",
  Click: "click",
  SubscriptionChange: "unsubscribed",
};

function parsePostmark(body: unknown): EmailEvent[] {
  if (!isRecord(body) || !str(body.RecordType)) {
    throw new Error("not a Postmark webhook payload (missing RecordType)");
  }
  const type = POSTMARK_TYPES[str(body.RecordType) ?? ""];
  const email = str(body.Email);
  if (!type || !email) return [];

  const bounceType = str(body.Type);
  return [
    {
      type,
      email,
      provider: "postmark",
      ...(str(body.MessageID) ? { messageId: str(body.MessageID) } : {}),
      occurredAt:
        str(body.BouncedAt) ??
        str(body.DeliveredAt) ??
        str(body.ReceivedAt) ??
        new Date().toISOString(),
      ...(type === "bounce" ? { hard: bounceType === "HardBounce" } : {}),
      ...(str(body.Description) ? { reason: str(body.Description) } : {}),
    },
  ];
}
