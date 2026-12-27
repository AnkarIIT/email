import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAddress, bareEmails } from "../src/transport/address.js";
import { PostmarkTransport } from "../src/transport/postmark.js";
import { SesTransport } from "../src/transport/ses.js";
import { SendGridTransport } from "../src/transport/sendgrid.js";
import { configFromEnv } from "../src/core/env-config.js";
import type { OutgoingMessage } from "../src/core/types.js";

// ---------------------------------------------------------------------------
// fetch stubbing
// ---------------------------------------------------------------------------

interface RecordedFetch {
  url: string;
  init: RequestInit;
}

let fetchCalls: RecordedFetch[] = [];
let nextResponse: { status: number; body?: unknown; headers?: Record<string, string> } = { status: 200, body: {} };

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function stubFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    fetchCalls.push({ url, init });
    return jsonResponse(nextResponse.status, nextResponse.body, nextResponse.headers);
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  fetchCalls = [];
  nextResponse = { status: 200, body: {} };
});

const message: OutgoingMessage = {
  from: "MyApp <no-reply@myapp.com>",
  to: ["Aisha <aisha@x.com>", "bob@y.com"],
  subject: "Hello",
  html: "<p>Hi</p>",
  text: "Hi",
  replyTo: "support@myapp.com",
};

// ---------------------------------------------------------------------------
// Address helper
// ---------------------------------------------------------------------------

describe("transport/address", () => {
  it("parses display-name and bare forms", () => {
    expect(parseAddress("MyApp <no-reply@myapp.com>")).toEqual({ email: "no-reply@myapp.com", name: "MyApp" });
    expect(parseAddress('"Doe, Jane" <jane@x.com>')).toEqual({ email: "jane@x.com", name: "Doe, Jane" });
    expect(parseAddress("bare@x.com")).toEqual({ email: "bare@x.com" });
    expect(bareEmails(["A <a@x.com>", "b@y.com"])).toEqual(["a@x.com", "b@y.com"]);
  });
});

// ---------------------------------------------------------------------------
// SendGrid
// ---------------------------------------------------------------------------

describe("transport/sendgrid", () => {
  it("posts the expected payload and reads X-Message-Id", async () => {
    stubFetch();
    nextResponse = { status: 202, body: {}, headers: { "x-message-id": "sg-1" } };
    const transport = new SendGridTransport({ apiKey: "SG.x" });
    const result = await transport.send(message);

    expect(result).toEqual({ id: "sg-1" });
    const init = fetchCalls[0].init;
    expect(fetchCalls[0].url).toBe("https://api.sendgrid.com/v3/mail/send");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer SG.x");
    const body = JSON.parse(init.body as string);
    expect(body.personalizations).toEqual([{ to: [{ email: "aisha@x.com" }, { email: "bob@y.com" }] }]);
    expect(body.from).toEqual({ email: "no-reply@myapp.com", name: "MyApp" });
    expect(body.content).toEqual([
      { type: "text/plain", value: "Hi" },
      { type: "text/html", value: "<p>Hi</p>" },
    ]);
    expect(body.reply_to).toEqual({ email: "support@myapp.com" });
  });

  it("throws with the API status on failure (mailer maps it to transport_failed)", async () => {
    stubFetch();
    nextResponse = { status: 403, body: { errors: [{ message: "forbidden" }] } };
    const transport = new SendGridTransport({ apiKey: "SG.x" });
    await expect(transport.send(message)).rejects.toThrow(/403/);
  });

  it("requires an apiKey", () => {
    expect(() => new SendGridTransport({ apiKey: "" })).toThrow(/apiKey/);
  });
});

// ---------------------------------------------------------------------------
// Postmark
// ---------------------------------------------------------------------------

describe("transport/postmark", () => {
  it("posts the expected payload and defaults to the outbound stream", async () => {
    stubFetch();
    nextResponse = { status: 200, body: { MessageID: "pm-1", ErrorCode: 0 } };
    const transport = new PostmarkTransport({ serverToken: "tok" });
    const result = await transport.send(message);

    expect(result).toEqual({ id: "pm-1" });
    const init = fetchCalls[0].init;
    expect(fetchCalls[0].url).toBe("https://api.postmarkapp.com/email");
    expect((init.headers as Record<string, string>)["X-Postmark-Server-Token"]).toBe("tok");
    const body = JSON.parse(init.body as string);
    expect(body.From).toBe("MyApp <no-reply@myapp.com>"); // Postmark takes the raw string
    expect(body.To).toBe("Aisha <aisha@x.com>, bob@y.com");
    expect(body.MessageStream).toBe("outbound");
  });

  it("surfaces Postmark's ErrorCode even on a 200 (their API quirk)", async () => {
    stubFetch();
    nextResponse = { status: 200, body: { ErrorCode: 300, Message: "Invalid From" } };
    const transport = new PostmarkTransport({ serverToken: "tok" });
    await expect(transport.send(message)).rejects.toThrow(/300.*Invalid From/);
  });

  it("requires a serverToken", () => {
    expect(() => new PostmarkTransport({ serverToken: "" })).toThrow(/serverToken/);
  });
});

// ---------------------------------------------------------------------------
// SES (SigV4)
// ---------------------------------------------------------------------------

describe("transport/ses", () => {
  const fixedNow = new Date("2026-12-28T03:00:00.000Z");
  const options = {
    region: "eu-central-1",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI",
    now: () => fixedNow,
  };

  it("sends a signed v2 SendEmail request", async () => {
    stubFetch();
    nextResponse = { status: 200, body: { MessageId: "ses-1" } };
    const transport = new SesTransport(options);
    const result = await transport.send(message);

    expect(result).toEqual({ id: "ses-1" });
    expect(fetchCalls[0].url).toBe("https://email.eu-central-1.amazonaws.com/v2/email/outbound-emails");

    const headers = fetchCalls[0].init.headers as Record<string, string>;
    expect(headers["X-Amz-Date"]).toBe("20261228T030000Z");
    expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261228\/eu-central-1\/ses\/aws4_request, /);
    expect(headers.Authorization).toContain("SignedHeaders=content-type;host;x-amz-date");
    expect(headers.Authorization).toMatch(/Signature=[0-9a-f]{64}$/);

    const body = JSON.parse(fetchCalls[0].init.body as string);
    expect(body.FromEmailAddress).toBe("MyApp <no-reply@myapp.com>");
    expect(body.Destination.ToAddresses).toEqual(["aisha@x.com", "bob@y.com"]);
    expect(body.Content.Simple.Subject.Data).toBe("Hello");
    expect(body.Content.Simple.Html.Data).toBe("<p>Hi</p>");
  });

  it("includes the session token in signature and headers when present", async () => {
    stubFetch();
    const transport = new SesTransport({ ...options, sessionToken: "tok-1" });
    await transport.send(message);
    const headers = fetchCalls[0].init.headers as Record<string, string>;
    expect(headers["X-Amz-Security-Token"]).toBe("tok-1");
    expect(headers.Authorization).toContain("x-amz-security-token");
  });

  it("deterministic signature: same inputs → same signature", async () => {
    stubFetch();
    const a = new SesTransport(options);
    const b = new SesTransport(options);
    await a.send(message);
    await b.send(message);
    const sigA = (fetchCalls[0].init.headers as Record<string, string>).Authorization;
    const sigB = (fetchCalls[1].init.headers as Record<string, string>).Authorization;
    expect(sigA).toBe(sigB);
  });

  it("throws with the API status on failure and validates constructor args", async () => {
    stubFetch();
    nextResponse = { status: 403, body: { message: "not authorized" } };
    const transport = new SesTransport(options);
    await expect(transport.send(message)).rejects.toThrow(/403.*not authorized/);
    // @ts-expect-error intentionally invalid
    expect(() => new SesTransport({ region: "" })).toThrow(/region/);
    expect(() => new SesTransport({ region: "us-1", accessKeyId: "", secretAccessKey: "x" })).toThrow(/accessKeyId/);
  });
});

// ---------------------------------------------------------------------------
// Env config for the new providers
// ---------------------------------------------------------------------------

describe("transport/env-config", () => {
  const base = { EMAIL_FROM: "a@a.dev" };

  it("builds sendgrid/postmark/ses transports from env", () => {
    expect(configFromEnv({ ...base, EMAIL_TRANSPORT: "sendgrid", SENDGRID_API_KEY: "SG.x" }).transport).toEqual({ type: "sendgrid", apiKey: "SG.x" });
    expect(
      configFromEnv({ ...base, EMAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: "tok", POSTMARK_MESSAGE_STREAM: "broadcasts" }).transport,
    ).toEqual({ type: "postmark", serverToken: "tok", messageStream: "broadcasts" });
    expect(
      configFromEnv({ ...base, EMAIL_TRANSPORT: "ses", AWS_REGION: "eu-central-1", AWS_ACCESS_KEY_ID: "ak", AWS_SECRET_ACCESS_KEY: "sk" }).transport,
    ).toEqual({ type: "ses", region: "eu-central-1", accessKeyId: "ak", secretAccessKey: "sk" });
  });

  it("fails loudly on missing provider credentials", () => {
    expect(() => configFromEnv({ ...base, EMAIL_TRANSPORT: "sendgrid" })).toThrow(/SENDGRID_API_KEY/);
    expect(() => configFromEnv({ ...base, EMAIL_TRANSPORT: "postmark" })).toThrow(/POSTMARK_SERVER_TOKEN/);
    expect(() => configFromEnv({ ...base, EMAIL_TRANSPORT: "ses" })).toThrow(/AWS_REGION/);
    expect(() => configFromEnv({ ...base, EMAIL_TRANSPORT: "ses", AWS_REGION: "eu-1" })).toThrow(/AWS_ACCESS_KEY_ID/);
  });
});
