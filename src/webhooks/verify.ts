import { createHmac, timingSafeEqual, verify as cryptoVerify, createPublicKey, X509Certificate } from "node:crypto";
import type { WebhookProvider, WebhookVerifyOptions } from "./types.js";

export type WebhookVerifyResult = { ok: true } | { ok: false; reason: string };

type Headers = Record<string, string | string[] | undefined>;

function header(headers: Headers, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function ok(result: WebhookVerifyResult): WebhookVerifyResult {
  return result;
}

/**
 * Verifies provider webhook signatures so a random internet scanner can't
 * inject fake "delivered" events (or worse, fake bounces that suppress
 * real users). Providers differ wildly:
 *
 *  - Resend → Svix scheme: HMAC-SHA256 over "id.timestamp.body" with a
 *    base64 `whsec_…` secret, plus a 5-minute replay window.
 *  - SendGrid → ECDSA-P256 signature (base64) over the raw body, verified
 *    with the public key shown in their dashboard.
 *  - SES → arrives via SNS: RSA-SHA1 signature over the canonical field
 *    list, verified with the X.509 certificate at SigningCertURL
 *    (restricted to *.amazonaws.com to block SSRF).
 *  - Postmark → no signature scheme; protect the URL with a secret path
 *    or the sidecar's bearer token.
 *
 * Providers without a configured secret/key fail CLOSED with an
 * explanatory reason — an unverified webhook is worth nothing.
 */
export async function verifyWebhookSignature(
  provider: WebhookProvider,
  headers: Headers,
  rawBody: string,
  options: WebhookVerifyOptions,
): Promise<WebhookVerifyResult> {
  switch (provider) {
    case "resend":
      return ok(verifySvix(headers, rawBody, options.resendSecret));
    case "sendgrid":
      return ok(await verifySendgrid(headers, rawBody, options.sendgridPublicKey));
    case "ses":
      return ok(await verifySns(headers, rawBody));
    case "postmark":
      return { ok: true };
    default: {
      const exhaustive: never = provider;
      return { ok: false, reason: `unknown provider ${String(exhaustive)}` };
    }
  }
}

// -- Svix (Resend) -------------------------------------------------------------

const SVIX_TOLERANCE_MS = 5 * 60 * 1000;

function verifySvix(headers: Headers, rawBody: string, secret: string | undefined): WebhookVerifyResult {
  if (!secret) return { ok: false, reason: "no Resend signing secret configured (MAILKEY_WEBHOOK_SECRET_RESEND)" };
  const id = header(headers, "svix-id");
  const timestamp = header(headers, "svix-timestamp");
  const signatureHeader = header(headers, "svix-signature");
  if (!id || !timestamp || !signatureHeader) {
    return { ok: false, reason: "missing svix-id / svix-timestamp / svix-signature headers" };
  }

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "svix-timestamp is not a number" };
  if (Math.abs(Date.now() - ts * 1000) > SVIX_TOLERANCE_MS) {
    return { ok: false, reason: "svix-timestamp outside the 5-minute replay window" };
  }

  const secretBytes = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", secretBytes).update(`${id}.${timestamp}.${rawBody}`).digest("base64");

  const candidates = signatureHeader.split(" ").flatMap((part) => {
    const [version, sig] = part.split(",");
    return version === "v1" && sig ? [sig] : [];
  });
  if (candidates.length === 0) return { ok: false, reason: "svix-signature has no v1 signature" };

  const expectedBuf = Buffer.from(expected, "utf8");
  for (const candidate of candidates) {
    const candidateBuf = Buffer.from(candidate, "utf8");
    if (candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: "signature mismatch" };
}

// -- SendGrid (ECDSA) -----------------------------------------------------------

async function verifySendgrid(
  headers: Headers,
  rawBody: string,
  publicKeyPem: string | undefined,
): Promise<WebhookVerifyResult> {
  if (!publicKeyPem) return { ok: false, reason: "no SendGrid public key configured (MAILKEY_WEBHOOK_PUBLIC_KEY_SENDGRID)" };
  const signature = header(headers, "x-twilio-email-event-webhook-signature");
  if (!signature) return { ok: false, reason: "missing x-twilio-email-event-webhook-signature header" };

  try {
    const key = createPublicKey(publicKeyPem);
    const valid = cryptoVerify(
      "sha256",
      Buffer.from(rawBody, "utf8"),
      key,
      Buffer.from(signature, "base64"),
    );
    return valid ? { ok: true } : { ok: false, reason: "ECDSA signature mismatch" };
  } catch (err) {
    return { ok: false, reason: `signature verification failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// -- SES via SNS (RSA-SHA1 over the canonical field list) ------------------------

const SNS_FIELDS: Record<string, string[]> = {
  Notification: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
  SubscriptionConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
  UnsubscribeConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
};

function snsCanonicalString(envelope: Record<string, unknown>, type: string): string | null {
  const fields = SNS_FIELDS[type];
  if (!fields) return null;
  return fields
    .filter((field) => envelope[field] !== undefined)
    .map((field) => `${field}\n${String(envelope[field])}\n`)
    .join("");
}

async function verifySns(_headers: Headers, rawBody: string): Promise<WebhookVerifyResult> {
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "SNS payload is not valid JSON" };
  }

  const type = typeof envelope.Type === "string" ? envelope.Type : "";
  const signature = typeof envelope.Signature === "string" ? envelope.Signature : "";
  const certUrl = typeof envelope.SigningCertURL === "string" ? envelope.SigningCertURL : "";
  if (!type || !signature || !certUrl) {
    return { ok: false, reason: "SNS payload missing Type/Signature/SigningCertURL" };
  }
  if (envelope.SignatureVersion !== "1") {
    return { ok: false, reason: `unsupported SNS SignatureVersion ${String(envelope.SignatureVersion)}` };
  }

  let certHost: string;
  try {
    certHost = new URL(certUrl).host;
  } catch {
    return { ok: false, reason: "SigningCertURL is not a valid URL" };
  }
  if (!certUrl.startsWith("https://") || !certHost.endsWith(".amazonaws.com")) {
    return { ok: false, reason: "SigningCertURL must be https on *.amazonaws.com (SSRF guard)" };
  }

  const canonical = snsCanonicalString(envelope, type);
  if (!canonical) return { ok: false, reason: `unknown SNS Type ${type}` };

  try {
    const certPem = await fetch(certUrl).then((r) => {
      if (!r.ok) throw new Error(`certificate fetch responded ${r.status}`);
      return r.text();
    });
    const publicKey = new X509Certificate(certPem).publicKey;
    const valid = cryptoVerify("sha1", Buffer.from(canonical, "utf8"), publicKey, Buffer.from(signature, "base64"));
    return valid ? { ok: true } : { ok: false, reason: "SNS signature mismatch" };
  } catch (err) {
    return { ok: false, reason: `SNS verification failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
