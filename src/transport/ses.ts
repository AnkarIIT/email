import { createHash, createHmac } from "node:crypto";
import type { OutgoingMessage, TransportAdapter, TransportSendResult } from "../core/types.js";
import { bareEmails } from "./address.js";

export interface SesAdapterOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** For temporary credentials (IAM roles already have their own). */
  sessionToken?: string;
  /** Override for localstack/moto testing. */
  endpoint?: string;
  /** Injectable clock for deterministic signatures (tests). */
  now?: () => Date;
}

const SERVICE = "ses";
const ALGORITHM = "AWS4-HMAC-SHA256";

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function amzDateFormat(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  // 2026-12-28T03:00:00.000Z → 20261228T030000Z
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/**
 * AWS SES v2 transport with zero-dependency SigV4 signing (node:crypto
 * only — no @aws-sdk). SES is the cheapest at scale (~$0.10/1000) and
 * has no daily cap; it is the natural upgrade path from free tiers.
 */
export class SesTransport implements TransportAdapter {
  readonly name = "ses";
  private readonly options: Required<Pick<SesAdapterOptions, "region" | "accessKeyId" | "secretAccessKey">> &
    SesAdapterOptions;
  private readonly endpoint: string;

  constructor(options: SesAdapterOptions) {
    if (!options.region) throw new Error("SesTransport requires a region (e.g. \"eu-central-1\").");
    if (!options.accessKeyId || !options.secretAccessKey) {
      throw new Error("SesTransport requires accessKeyId and secretAccessKey.");
    }
    this.options = options;
    this.endpoint = options.endpoint ?? `https://email.${options.region}.amazonaws.com/v2/email/outbound-emails`;
  }

  async send(message: OutgoingMessage): Promise<TransportSendResult> {
    const { amzDate, dateStamp } = amzDateFormat((this.options.now ?? (() => new Date()))());
    const body = JSON.stringify({
      FromEmailAddress: message.from,
      Destination: { ToAddresses: bareEmails(message.to) },
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: "UTF-8" },
          ...(message.html ? { Html: { Data: message.html, Charset: "UTF-8" } } : {}),
          ...(message.text ? { Text: { Data: message.text, Charset: "UTF-8" } } : {}),
        },
      },
      ...(message.replyTo ? { ReplyToAddresses: [message.replyTo] } : {}),
    });

    const url = new URL(this.endpoint);
    const headers = this.sign({
      method: "POST",
      url,
      body,
      amzDate,
      dateStamp,
    });

    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body,
    });

    const data = (await response.json().catch(() => ({}))) as { MessageId?: string; message?: string; Message?: string };
    if (!response.ok) {
      const err = new Error(
        `SES API responded ${response.status}: ${data.message ?? data.Message ?? response.statusText}`,
      ) as Error & { status?: number };
      err.status = response.status;
      throw err;
    }

    return { id: data.MessageId };
  }

  /** Computes SigV4 headers for the request. */
  private sign(input: { method: string; url: URL; body: string; amzDate: string; dateStamp: string }): Record<string, string> {
    const { region, accessKeyId, secretAccessKey, sessionToken } = this.options;
    const host = input.url.host;
    const payloadHash = sha256Hex(input.body);

    const canonicalHeaders =
      `content-type:application/json\n` +
      `host:${host}\n` +
      `x-amz-date:${input.amzDate}\n` +
      (sessionToken ? `x-amz-security-token:${sessionToken}\n` : "");
    const signedHeaders = sessionToken
      ? "content-type;host;x-amz-date;x-amz-security-token"
      : "content-type;host;x-amz-date";

    const canonicalRequest = [
      input.method,
      input.url.pathname,
      "", // empty query string
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const scope = `${input.dateStamp}/${region}/${SERVICE}/aws4_request`;
    const stringToSign = [ALGORITHM, input.amzDate, scope, sha256Hex(canonicalRequest)].join("\n");

    const kDate = hmac(Buffer.from(`AWS4${secretAccessKey}`, "utf8"), input.dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, SERVICE);
    const kSigning = hmac(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

    const headers: Record<string, string> = {
      "X-Amz-Date": input.amzDate,
      Authorization: `${ALGORITHM} Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (sessionToken) headers["X-Amz-Security-Token"] = sessionToken;
    return headers;
  }
}
