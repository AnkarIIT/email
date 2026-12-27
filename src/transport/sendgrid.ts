import type { OutgoingMessage, TransportAdapter, TransportSendResult } from "../core/types.js";
import { bareEmails, parseAddress } from "./address.js";

const SENDGRID_ENDPOINT = "https://api.sendgrid.com/v3/mail/send";

export interface SendGridAdapterOptions {
  apiKey: string;
  /** Override for proxies/self-hosted mocks. */
  endpoint?: string;
}

/**
 * SendGrid HTTP transport via native fetch — no SDK dependency.
 * Free tier: ~100 emails/day. Success is HTTP 202; the message id rides
 * on the X-Message-Id response header.
 */
export class SendGridTransport implements TransportAdapter {
  readonly name = "sendgrid";
  private readonly apiKey: string;
  private readonly endpoint: string;

  constructor(options: SendGridAdapterOptions) {
    if (!options.apiKey) throw new Error("SendGridTransport requires an apiKey (SENDGRID_API_KEY).");
    this.apiKey = options.apiKey;
    this.endpoint = options.endpoint ?? SENDGRID_ENDPOINT;
  }

  async send(message: OutgoingMessage): Promise<TransportSendResult> {
    const from = parseAddress(message.from);

    const content: Array<{ type: string; value: string }> = [];
    if (message.text) content.push({ type: "text/plain", value: message.text });
    if (message.html) content.push({ type: "text/html", value: message.html });

    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        personalizations: [{ to: bareEmails(message.to).map((email) => ({ email })) }],
        from: { email: from.email, ...(from.name ? { name: from.name } : {}) },
        subject: message.subject,
        ...(content.length > 0 ? { content } : {}),
        ...(message.replyTo ? { reply_to: { email: parseAddress(message.replyTo).email } } : {}),
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const err = new Error(`SendGrid API responded ${response.status}: ${body || response.statusText}`) as Error & {
        status?: number;
      };
      err.status = response.status;
      throw err;
    }

    // 202 Accepted — empty body, id in the header.
    return { id: response.headers.get("x-message-id") ?? undefined };
  }
}
