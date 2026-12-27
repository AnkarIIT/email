import { readFileSync } from "node:fs";
import { createHash, createHmac, createPrivateKey, createSign, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSidecarRequest, type SidecarOptions, type SidecarRequest } from "../src/sidecar/handler.js";
import { parseWebhookEvents } from "../src/webhooks/parse.js";
import { verifyWebhookSignature } from "../src/webhooks/verify.js";
import { createEmail } from "../src/core/mailer.js";
import type { EmailClient, EmailEvent } from "../src/core/types.js";

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

describe("webhooks/parse", () => {
  it("parses Resend delivered/bounced envelopes", () => {
    const delivered = parseWebhookEvents("resend", {
      type: "email.delivered",
      created_at: "2026-12-28T04:00:00Z",
      data: { to: ["u@x.com"], message_id: "r-1" },
    });
    expect(delivered).toEqual([
      { type: "delivered", email: "u@x.com", provider: "resend", messageId: "r-1", occurredAt: "2026-12-28T04:00:00Z" },
    ]);

    const bounced = parseWebhookEvents("resend", {
      type: "email.bounced",
      created_at: "2026-12-28T04:00:00Z",
      data: { to: ["u@x.com"], message_id: "r-2", bounce: { message: "mailbox unavailable" } },
    });
    expect(bounced[0].type).toBe("bounce");
    expect(bounced[0].hard).toBe(false);
    expect(bounced[0].reason).toBe("mailbox unavailable");

    expect(parseWebhookEvents("resend", { type: "email.sent", data: { to: ["u@x.com"] } })).toEqual([]);
    expect(() => parseWebhookEvents("resend", { hello: true })).toThrow(/Resend/);
  });

  it("parses SendGrid event arrays incl. dropped-as-hard-bounce", () => {
    const events = parseWebhookEvents("sendgrid", [
      { event: "delivered", email: "a@x.com", timestamp: 1798400000, sg_message_id: "sg-1" },
      { event: "bounce", email: "b@x.com", timestamp: 1798400001, type: "hard", reason: "550 unknown user" },
      { event: "dropped", email: "c@x.com", timestamp: 1798400002, reason: "invalid domain" },
      { event: "spamreport", email: "d@x.com", timestamp: 1798400003 },
      { event: "bogus_event", email: "e@x.com", timestamp: 1798400004 },
    ]);
    expect(events.map((e) => [e.type, e.email, e.hard])).toEqual([
      ["delivered", "a@x.com", undefined],
      ["bounce", "b@x.com", true],
      ["bounce", "c@x.com", true],
      ["complaint", "d@x.com", undefined],
    ]);
    expect(events[0].messageId).toBe("sg-1");
    expect(() => parseWebhookEvents("sendgrid", { event: "delivered" })).toThrow(/array/);
  });

  it("parses SES-over-SNS bounce/delivery notifications, ignores confirmations", () => {
    const notification = {
      Type: "Notification",
      MessageId: "sns-1",
      Message: JSON.stringify({
        eventType: "Bounce",
        mail: { messageId: "ses-1", timestamp: "2026-12-28T03:00:00Z", destination: ["b@x.com"] },
        bounce: {
          bounceType: "Permanent",
          bouncedAt: "2026-12-28T03:01:00Z",
          bouncedRecipients: [{ emailAddress: "b@x.com", diagnosticCode: "smtp; 550 user unknown" }],
        },
      }),
    };
    const [event] = parseWebhookEvents("ses", notification);
    expect(event).toMatchObject({ type: "bounce", email: "b@x.com", provider: "ses", hard: true, messageId: "ses-1", reason: "smtp; 550 user unknown" });

    const transient = parseWebhookEvents("ses", {
      Type: "Notification",
      Message: JSON.stringify({
        eventType: "Delivery",
        mail: { messageId: "ses-2", timestamp: "2026-12-28T03:00:00Z", destination: ["a@x.com"] },
        delivery: { timestamp: "2026-12-28T03:02:00Z", recipients: ["a@x.com"] },
      }),
    });
    expect(transient[0]).toMatchObject({ type: "delivered", email: "a@x.com" });

    expect(parseWebhookEvents("ses", { Type: "SubscriptionConfirmation", Message: "x" })).toEqual([]);
    expect(() => parseWebhookEvents("ses", { nope: true })).toThrow(/SES/);
  });

  it("parses Postmark records with hard/soft bounce classification", () => {
    const hard = parseWebhookEvents("postmark", {
      RecordType: "Bounce", Email: "b@x.com", MessageID: "pm-1", Type: "HardBounce",
      Description: "The server was unable to deliver", BouncedAt: "2026-12-28T03:00:00Z",
    });
    expect(hard[0]).toMatchObject({ type: "bounce", email: "b@x.com", hard: true, messageId: "pm-1" });

    const soft = parseWebhookEvents("postmark", { RecordType: "Bounce", Email: "b@x.com", Type: "SoftBounce" });
    expect(soft[0].hard).toBe(false);

    const delivery = parseWebhookEvents("postmark", { RecordType: "Delivery", Email: "a@x.com", MessageID: "pm-2" });
    expect(delivery[0].type).toBe("delivered");
    expect(() => parseWebhookEvents("postmark", { Email: "a@x.com" })).toThrow(/Postmark/);
  });
});

// ---------------------------------------------------------------------------
// Signature verification
// ---------------------------------------------------------------------------

/** Fedora-style crypto policies block SHA-1 signatures; SNS mandates them. */
const sha1Available = (() => {
  try {
    const { generateKeyPairSync: gen } = require("node:crypto") as typeof import("node:crypto");
    const { privateKey } = gen("rsa", { modulusLength: 2048 });
    cryptoSign("sha1", Buffer.from("probe"), privateKey);
    return true;
  } catch {
    return false;
  }
})();

describe("webhooks/verify", () => {
  const body = JSON.stringify({ type: "email.delivered", data: { to: ["u@x.com"] } });

  it("Svix (Resend): valid signature passes, tampering and replay fail, no secret fails closed", async () => {
    const secret = `whsec_${createHash("sha256").update("test-secret").digest("base64")}`;
    const id = "msg_1";
    const timestamp = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64"))
      .update(`${id}.${timestamp}.${body}`)
      .digest("base64");
    const headers = { "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": `v1,${sig}` };

    expect(await verifyWebhookSignature("resend", headers, body, { resendSecret: secret })).toEqual({ ok: true });

    const tampered = await verifyWebhookSignature("resend", headers, body.replace("delivered", "bounced"), { resendSecret: secret });
    expect(tampered.ok).toBe(false);

    const stale = await verifyWebhookSignature(
      "resend",
      { ...headers, "svix-timestamp": String(timestamp - 3600) },
      body,
      { resendSecret: secret },
    );
    expect(stale).toMatchObject({ ok: false });

    expect(await verifyWebhookSignature("resend", headers, body, {})).toMatchObject({ ok: false, });
  });

  it("SendGrid: ECDSA signature verifies with the dashboard public key", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const signature = createSign("sha256").update(body).sign(privateKey).toString("base64");
    const headers = { "x-twilio-email-event-webhook-signature": signature };
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    expect(await verifyWebhookSignature("sendgrid", headers, body, { sendgridPublicKey: publicKeyPem })).toEqual({ ok: true });
    expect(await verifyWebhookSignature("sendgrid", headers, body + " ", { sendgridPublicKey: publicKeyPem })).toMatchObject({ ok: false });
    expect(await verifyWebhookSignature("sendgrid", headers, body, {})).toMatchObject({ ok: false });
  });

  it.runIf(sha1Available)("SES/SNS: RSA-SHA1 over the canonical string, cert restricted to amazonaws.com", async () => {
    const privateKey = createPrivateKey(readFileSync(new URL("./fixtures/sns-test-key.pem", import.meta.url)));
    const certPem = readFileSync(new URL("./fixtures/sns-test-cert.pem", import.meta.url), "utf8");

    const message = JSON.stringify({ eventType: "Bounce", mail: { messageId: "m-1" } });
    const envelope: Record<string, unknown> = {
      Type: "Notification",
      MessageId: "mid-1",
      Message: message,
      Timestamp: "2026-12-28T04:00:00Z",
      TopicArn: "arn:aws:sns:eu-central-1:123456789:mailkey",
      SignatureVersion: "1",
      SigningCertURL: "https://sns.eu-central-1.amazonaws.com/cert.pem",
    };
    // Canonical string per SNS spec: present fields in the fixed order.
    const canonical = ["Message", "MessageId", "Timestamp", "TopicArn", "Type"]
      .map((f) => `${f}\n${String(envelope[f])}\n`)
      .join("");
    envelope.Signature = cryptoSign("sha1", Buffer.from(canonical, "utf8"), privateKey).toString("base64");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(certPem, { status: 200 })));
    expect(await verifyWebhookSignature("ses", {}, JSON.stringify(envelope), {})).toEqual({ ok: true });

    envelope.Signature = Buffer.from("wrong").toString("base64");
    expect(await verifyWebhookSignature("ses", {}, JSON.stringify(envelope), {})).toMatchObject({ ok: false });

    const evil = { ...envelope, SigningCertURL: "https://evil.example.com/cert.pem" };
    delete (evil as Record<string, unknown>).Signature;
    const evilCanonical = ["Message", "MessageId", "Timestamp", "TopicArn", "Type"].map((f) => `${f}\n${String(envelope[f])}\n`).join("");
    evil.Signature = cryptoSign("sha1", Buffer.from(evilCanonical, "utf8"), privateKey).toString("base64");
    expect(await verifyWebhookSignature("ses", {}, JSON.stringify(evil), {})).toMatchObject({ ok: false, });

    expect(
      await verifyWebhookSignature("ses", {}, JSON.stringify({ Type: "Notification", MessageId: "m", Message: "m", Timestamp: "t", TopicArn: "arn" }), {}),
    ).toMatchObject({ ok: false });
    vi.unstubAllGlobals();
  });

  it("Postmark has no signature scheme (protected by URL/token instead)", async () => {
    expect(await verifyWebhookSignature("postmark", {}, body, {})).toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// Sidecar webhook route
// ---------------------------------------------------------------------------

function sidecarRequest(overrides: Partial<SidecarRequest> & Pick<SidecarRequest, "url">): SidecarRequest {
  return { method: "POST", headers: {}, body: null, ...overrides };
}

describe("webhooks/sidecar", () => {
  const events: EmailEvent[] = [];

  function client(): EmailClient {
    return createEmail({
      from: "T <n@t.dev>",
      transport: { type: "custom", adapter: { name: "x", async send() { return {}; } } },
      otp: { secret: "s" },
    }) as EmailClient;
  }

  afterEach(() => {
    events.length = 0;
    vi.unstubAllGlobals();
  });

  async function signedResendPost(options: SidecarOptions, bodyText: string, timestampOffsetSec = 0) {
    const secret = options.webhookVerify?.resendSecret!;
    const id = "msg_test";
    const timestamp = Math.floor(Date.now() / 1000) + timestampOffsetSec;
    const sig = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64"))
      .update(`${id}.${timestamp}.${bodyText}`)
      .digest("base64");
    return handleSidecarRequest(options, {
      method: "POST",
      url: "/webhooks/resend",
      headers: { "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": `v1,${sig}` },
      body: bodyText,
    });
  }

  it("verified webhooks fan out to the callback and the forward URL", async () => {
    const forwardCalls: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      forwardCalls.push({ url: String(url), init });
      return new Response("{}", { status: 200 });
    }));

    const options: SidecarOptions = {
      client: client(),
      webhookVerify: { resendSecret: "whsec_" + createHash("sha256").update("k").digest("base64") },
      onWebhookEvent: (e) => events.push(...e),
      webhookForwardUrl: "https://backend.dev/hooks/mailkey",
    };
    const payload = JSON.stringify({ type: "email.delivered", created_at: "2026-12-28T04:00:00Z", data: { to: ["u@x.com"], message_id: "r-9" } });
    const res = await signedResendPost(options, payload);

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, events: 1, forwarded: true });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "delivered", email: "u@x.com", provider: "resend" });
    expect(forwardCalls).toHaveLength(1);
    expect((forwardCalls[0] as { url: string }).url).toBe("https://backend.dev/hooks/mailkey");
    const forwardedBody = JSON.parse((forwardCalls[0] as { init: RequestInit }).init!.body as string);
    expect(forwardedBody.provider).toBe("resend");
    expect(forwardedBody.events[0].email).toBe("u@x.com");
  });

  it("bad signatures get 401 and never reach the handlers", async () => {
    const options: SidecarOptions = {
      client: client(),
      webhookVerify: { resendSecret: "whsec_" + createHash("sha256").update("k").digest("base64") },
      onWebhookEvent: (e) => events.push(...e),
    };
    const res = await signedResendPost(options, JSON.stringify({ type: "email.delivered", data: { to: ["u@x.com"] } }), -600);
    expect(res.status).toBe(401);
    expect((res.json as { error: { code: string } }).error.code).toBe("webhook_signature_invalid");
    expect(events).toHaveLength(0);
  });

  it.runIf(sha1Available)("SES subscription confirmations are verified then completed via SubscribeURL", async () => {
    const privateKey = createPrivateKey(readFileSync(new URL("./fixtures/sns-test-key.pem", import.meta.url)));
    const certPem = readFileSync(new URL("./fixtures/sns-test-cert.pem", import.meta.url), "utf8");

    const envelope: Record<string, unknown> = {
      Type: "SubscriptionConfirmation",
      MessageId: "mid-9",
      SubscribeURL: "https://sns.eu-central-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=arn",
      Timestamp: "2026-12-28T04:00:00Z",
      Token: "token-9",
      TopicArn: "arn:aws:sns:eu-central-1:123456789:mailkey",
      SignatureVersion: "1",
      SigningCertURL: "https://sns.eu-central-1.amazonaws.com/cert.pem",
    };
    const canonical = ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"]
      .filter((f) => envelope[f] !== undefined)
      .map((f) => `${f}\n${String(envelope[f])}\n`)
      .join("");
    envelope.Signature = cryptoSign("sha1", Buffer.from(canonical, "utf8"), privateKey).toString("base64");

    const visited: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      visited.push(String(url));
      if (String(url).includes("cert.pem")) return new Response(certPem, { status: 200 });
      return new Response("ok", { status: 200 });
    }));
    const options: SidecarOptions = { client: client(), onWebhookEvent: (e) => events.push(...e) };
    const res = await handleSidecarRequest(options, {
      method: "POST",
      url: "/webhooks/ses",
      headers: {},
      body: JSON.stringify(envelope),
    });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, confirmed: true });
    // The first fetch is the signing certificate; the confirmation visit comes after.
    expect(visited.some((url) => url.includes("Action=ConfirmSubscription"))).toBe(true);
  });

  it("SES guards run before any signature math (SSRF-safe on every machine)", async () => {
    const options: SidecarOptions = { client: client() };
    const evil = await handleSidecarRequest(options, {
      method: "POST",
      url: "/webhooks/ses",
      headers: {},
      body: JSON.stringify({
        Type: "SubscriptionConfirmation",
        MessageId: "m",
        SubscribeURL: "https://sns.eu-central-1.amazonaws.com/?Action=ConfirmSubscription",
        Timestamp: "t",
        Token: "tok",
        TopicArn: "arn",
        SignatureVersion: "1",
        Signature: Buffer.from("garbage").toString("base64"),
        SigningCertURL: "https://evil.example.com/cert.pem",
      }),
    });
    expect(evil.status).toBe(401);
    expect((evil.json as { error: { message: string } }).error.message).toContain("amazonaws.com");

    const missing = await verifyWebhookSignature("ses", {}, JSON.stringify({ Type: "Notification", MessageId: "m", Message: "m" }), {});
    expect(missing).toMatchObject({ ok: false });
  });

  it("unknown providers 404 and parse errors 400", async () => {
    const options: SidecarOptions = { client: client() };
    const unknown = await handleSidecarRequest(options, sidecarRequest({ url: "/webhooks/mailer-daemon", body: "{}" }));
    expect(unknown.status).toBe(404);

    // postmark needs no signature, so a malformed body surfaces as a parse error
    const bad = await handleSidecarRequest(options, sidecarRequest({ url: "/webhooks/postmark", body: "{oops" }));
    expect(bad.status).toBe(400);
  });
});
