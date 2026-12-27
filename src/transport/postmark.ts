import type { OutgoingMessage, TransportAdapter, TransportSendResult } from "../core/types.js";

const POSTMARK_ENDPOINT = "https://api.postmarkapp.com/email";

export interface PostmarkAdapterOptions {
  serverToken: string;
  /** Postmark message stream. Default "outbound" (transactional). */
  messageStream?: string;
  /** Override for proxies/self-hosted mocks. */
  endpoint?: string;
}

/**
 * Postmark HTTP transport via native fetch — no SDK dependency.
 * Postmark has no permanent free tier (100/month trial), but it is the
 * deliverability gold standard, so we keep it one config line away.
 */
export class PostmarkTransport implements TransportAdapter {
  readonly name = "postmark";
  private readonly serverToken: string;
  private readonly messageStream: string;
  private readonly endpoint: string;

  constructor(options: PostmarkAdapterOptions) {
    if (!options.serverToken) throw new Error("PostmarkTransport requires a serverToken (POSTMARK_SERVER_TOKEN).");
    this.serverToken = options.serverToken;
    this.messageStream = options.messageStream ?? "outbound";
    this.endpoint = options.endpoint ?? POSTMARK_ENDPOINT;
  }

  async send(message: OutgoingMessage): Promise<TransportSendResult> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        "X-Postmark-Server-Token": this.serverToken,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        From: message.from, // Postmark accepts "Name <email>" as-is
        To: message.to.join(", "),
        Subject: message.subject,
        ...(message.html ? { HtmlBody: message.html } : {}),
        ...(message.text ? { TextBody: message.text } : {}),
        ...(message.replyTo ? { ReplyTo: message.replyTo } : {}),
        MessageStream: this.messageStream,
      }),
    });

    const data = (await response.json().catch(() => ({}))) as { MessageID?: string; Message?: string; ErrorCode?: number };
    if (!response.ok || data.ErrorCode) {
      const err = new Error(
        `Postmark API responded ${response.status} (code ${data.ErrorCode ?? "?"}): ${data.Message ?? "request failed"}`,
      ) as Error & { status?: number };
      err.status = response.status;
      throw err;
    }

    return { id: data.MessageID };
  }
}
