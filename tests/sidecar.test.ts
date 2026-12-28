import { describe, expect, it } from "vitest";
import { configFromEnv, createEmailFromEnv } from "../src/core/env-config.js";
import { handleSidecarRequest, type SidecarOptions, type SidecarRequest } from "../src/sidecar/handler.js";
import { startSidecar } from "../src/sidecar/server.js";
import { RateLimiter } from "../src/sidecar/rate-limit.js";
import type { EmailClient, SendResult } from "../src/core/types.js";

// ---------------------------------------------------------------------------
// Mock EmailClient whose send()/otp.* results we script per test.
// ---------------------------------------------------------------------------

function mockClient(sends: SendResult[] = [], otpSends: SendResult[] = [], verify?: unknown): EmailClient {
  let s = 0;
  let o = 0;
  return {
    async send() {
      return sends[Math.min(s++, sends.length - 1)];
    },
    otp: {
      async send() {
        return otpSends[Math.min(o++, otpSends.length - 1)];
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async verify() {
        if (verify) return verify as never;
        throw new Error("verify not scripted");
      },
    },
    transport: { name: "mock", async send() { return {}; } },
    async close() {},
  };
}

function request(overrides: Partial<SidecarRequest> & Pick<SidecarRequest, "url">): SidecarRequest {
  return { method: "POST", headers: {}, body: null, ...overrides };
}

async function call(opts: SidecarOptions, req: SidecarRequest) {
  return handleSidecarRequest(opts, req);
}

// ---------------------------------------------------------------------------
// Routes + happy paths
// ---------------------------------------------------------------------------

describe("sidecar/routes", () => {
  it("GET /health reports service + version", async () => {
    const res = await call({ client: mockClient() }, request({ method: "GET", url: "/health" }));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, service: "mailkey-sidecar" });
  });

  it("POST /emails returns 200 { ok, id } on success", async () => {
    const client = mockClient([{ ok: true, id: "abc-123" }]);
    const res = await call(
      { client },
      request({ url: "/emails", body: JSON.stringify({ to: "u@x.com", subject: "Hi", template: "welcome" }) }),
    );
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, id: "abc-123" });
  });

  it("POST /otp/verify always returns 200 with the outcome as data", async () => {
    const client = mockClient([], [], { valid: false, reason: "expired" });
    const res = await call(
      { client },
      request({ url: "/otp/verify", body: JSON.stringify({ to: "u@x.com", code: "123456" }) }),
    );
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ valid: false, reason: "expired" });
  });

  it("unknown route → 404, wrong method → 405", async () => {
    const notFound = await call({ client: mockClient() }, request({ url: "/nope", body: "{}" }));
    expect(notFound.status).toBe(404);
    const wrongMethod = await call({ client: mockClient() }, request({ method: "GET", url: "/emails" }));
    expect(wrongMethod.status).toBe(405);
  });

  it("invalid JSON body → 400", async () => {
    const res = await call({ client: mockClient() }, request({ url: "/emails", body: "{nope" }));
    expect(res.status).toBe(400);
    expect((res.json as { error: { code: string } }).error.code).toBe("invalid_json");
  });
});

// ---------------------------------------------------------------------------
// Error mapping — the never-throws contract over HTTP
// ---------------------------------------------------------------------------

describe("sidecar/error mapping", () => {
  const cases: Array<{ send: SendResult; status: number; code: string }> = [
    { send: { ok: false, error: { code: "invalid_input", message: "no recipient", retryable: false } }, status: 400, code: "invalid_input" },
    { send: { ok: false, error: { code: "template_error", message: "unknown template", retryable: false } }, status: 400, code: "template_error" },
    { send: { ok: false, error: { code: "rate_limited", message: "hourly cap", retryable: true } }, status: 429, code: "rate_limited" },
    { send: { ok: false, error: { code: "transport_failed", message: "smtp dead", retryable: true } }, status: 502, code: "transport_failed" },
    { send: { ok: false, error: { code: "something_new", message: "?", retryable: false } }, status: 500, code: "something_new" },
  ];

  for (const { send, status, code } of cases) {
    it(`maps ${code} → ${status}`, async () => {
      const res = await call({ client: mockClient([send]) }, request({ url: "/emails", body: "{}" }));
      expect(res.status).toBe(status);
      expect((res.json as { error: { code: string } }).error.code).toBe(code);
    });
  }

  it("maps otp_cooldown_active → 429", async () => {
    const client = mockClient([], [{ ok: false, error: { code: "otp_cooldown_active", message: "wait 60s", retryable: true } }]);
    const res = await call({ client }, request({ url: "/otp/send", body: JSON.stringify({ to: "u@x.com" }) }));
    expect(res.status).toBe(429);
    expect((res.json as { error: { code: string } }).error.code).toBe("otp_cooldown_active");
  });

  it("OTP-disabled client → 503 otp_disabled, not a 500", async () => {
    const client: EmailClient = {
      async send() { return { ok: true, id: "x" }; },
      otp: {
        send() { throw new Error('[mailkey] OTP is not enabled — pass `otp: { secret: "..." }` to createEmail().'); },
        verify() { throw new Error("[mailkey] OTP is not enabled"); },
      },
      transport: { name: "mock", async send() { return {}; } },
      async close() {},
    };
    const send = await call({ client }, request({ url: "/otp/send", body: "{}" }));
    const verify = await call({ client }, request({ url: "/otp/verify", body: "{}" }));
    expect(send.status).toBe(503);
    expect((send.json as { error: { code: string } }).error.code).toBe("otp_disabled");
    expect(verify.status).toBe(503);
  });

  it("a throwing handler still gets a 500 JSON answer (never throws)", async () => {
    const client: EmailClient = {
      async send() { throw new Error("boom"); },
      otp: { async send() { return { ok: true, id: "x" }; }, async verify() { return { valid: true }; } },
      transport: { name: "mock", async send() { return {}; } },
      async close() {},
    };
    const res = await call({ client }, request({ url: "/emails", body: "{}" }));
    expect(res.status).toBe(500);
    expect((res.json as { error: { code: string } }).error.code).toBe("internal");
  });
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

describe("sidecar/auth", () => {
  const authed = (token: string | null, header?: string) =>
    call({ client: mockClient([{ ok: true, id: "i" }]), token }, request({ url: "/emails", headers: header ? { authorization: header } : {}, body: "{}" }));

  it("rejects missing/wrong tokens with 401 when a token is configured", async () => {
    expect((await authed("s3cret")).status).toBe(401);
    expect((await authed("s3cret", "Basic dXNlcjpwYXNz")).status).toBe(401);
    expect((await authed("s3cret", "Bearer wrong")).status).toBe(401);
  });

  it("accepts the right bearer token", async () => {
    const res = await authed("s3cret", "Bearer s3cret");
    expect(res.status).toBe(200);
  });

  it("auth is off when no token is configured", async () => {
    const res = await authed(null);
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Real HTTP server (integration)
// ---------------------------------------------------------------------------

describe("sidecar/server", () => {
  it("serves JSON over real HTTP and closes cleanly", async () => {
    const handle = await startSidecar({ client: mockClient([{ ok: true, id: "http-1" }]), port: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/emails`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "u@x.com", subject: "s", html: "<p>hi</p>" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, id: "http-1" });
    } finally {
      await handle.close();
    }
  });

  it("rejects oversized bodies with 413", async () => {
    const handle = await startSidecar({ client: mockClient(), port: 0, maxBodyBytes: 64 });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/emails`, {
        method: "POST",
        body: JSON.stringify({ html: "x".repeat(1000) }),
      });
      expect(res.status).toBe(413);
      expect((await res.json() as { error: { code: string } }).error.code).toBe("payload_too_large");
    } finally {
      await handle.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Rate limiting (free, in-process per-IP)
// ---------------------------------------------------------------------------

describe("sidecar/rate-limit", () => {
  it("allows up to max then blocks until the window resets", () => {
    const limiter = new RateLimiter({ windowMs: 60_000, max: 2 });
    const t0 = 1_000_000;
    expect(limiter.check("1.2.3.4", t0)).toEqual({ allowed: true, remaining: 1, retryAfterSeconds: 0 });
    expect(limiter.check("1.2.3.4", t0 + 1_000)).toEqual({ allowed: true, remaining: 0, retryAfterSeconds: 0 });
    const blocked = limiter.check("1.2.3.4", t0 + 2_000);
    expect(blocked).toEqual({ allowed: false, remaining: 0, retryAfterSeconds: 58 });
    // Separate keys (IPs) don't share a window.
    expect(limiter.check("5.6.7.8", t0 + 2_000).allowed).toBe(true);
    // Window resets after windowMs.
    expect(limiter.check("1.2.3.4", t0 + 60_001).allowed).toBe(true);
  });

  it("rejects invalid configuration", () => {
    expect(() => new RateLimiter({ windowMs: 0, max: 1 })).toThrow(/windowMs/);
    expect(() => new RateLimiter({ windowMs: 1_000, max: 0 })).toThrow(/max/);
  });

  it("returns 429 rate_limited once the per-IP cap is hit", async () => {
    const options: SidecarOptions = {
      client: mockClient([{ ok: true, id: "x" }]),
      rateLimit: { windowMs: 60_000, max: 2 },
    };
    const hit = () => call(options, request({ url: "/emails", body: "{}", ip: "1.2.3.4" }));
    expect((await hit()).status).toBe(200);
    expect((await hit()).status).toBe(200);
    const blocked = await hit();
    expect(blocked.status).toBe(429);
    expect((blocked.json as { error: { code: string } }).error.code).toBe("rate_limited");
    // Another IP is unaffected (and does not reset the first IP's window).
    expect((await call(options, request({ url: "/emails", body: "{}", ip: "5.6.7.8" }))).status).toBe(200);
    expect((await hit()).status).toBe(429);
  });

  it("leaves /health unthrottled", async () => {
    const options: SidecarOptions = { client: mockClient(), rateLimit: { windowMs: 60_000, max: 1 } };
    const health = () => call(options, request({ method: "GET", url: "/health", ip: "1.2.3.4" }));
    expect((await health()).status).toBe(200);
    expect((await health()).status).toBe(200);
  });

  it("real HTTP server applies the limiter per client IP", async () => {
    const handle = await startSidecar({
      client: mockClient([{ ok: true, id: "r" }]),
      port: 0,
      rateLimit: { windowMs: 60_000, max: 1 },
    });
    try {
      const post = () =>
        fetch(`http://127.0.0.1:${handle.port}/emails`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
      expect((await post()).status).toBe(200);
      expect((await post()).status).toBe(429);
      expect((await fetch(`http://127.0.0.1:${handle.port}/health`)).status).toBe(200);
    } finally {
      await handle.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Env config
// ---------------------------------------------------------------------------

describe("sidecar/env-config", () => {
  it("defaults to console transport and requires EMAIL_FROM", () => {
    const cfg = configFromEnv({ EMAIL_FROM: "App <n@a.dev>" });
    expect(cfg.transport).toEqual({ type: "console" });
    expect(cfg.from).toBe("App <n@a.dev>");
    expect(() => configFromEnv({})).toThrow(/EMAIL_FROM/);
  });

  it("builds resend/smtp transports and otp/quota blocks", () => {
    const resend = configFromEnv({ EMAIL_FROM: "a@a.dev", EMAIL_TRANSPORT: "resend", RESEND_API_KEY: "re_x", OTP_SECRET: "s", OTP_TTL_SECONDS: "120", QUOTA_HOURLY_CAP: "50" });
    expect(resend.transport).toEqual({ type: "resend", apiKey: "re_x" });
    expect(resend.otp).toMatchObject({ secret: "s", ttlSeconds: 120 });
    expect(resend.quotaGuard).toEqual({ hourlyCap: 50 });

    const smtp = configFromEnv({ EMAIL_FROM: "a@a.dev", EMAIL_TRANSPORT: "smtp", SMTP_HOST: "smtp.a.dev", SMTP_PORT: "465", SMTP_SECURE: "true", SMTP_USER: "u", SMTP_PASS: "p" });
    expect(smtp.transport).toEqual({ type: "smtp", host: "smtp.a.dev", port: 465, secure: true, auth: { user: "u", pass: "p" } });
  });

  it("fails loudly on missing/invalid values", () => {
    expect(() => configFromEnv({ EMAIL_FROM: "a@a.dev", EMAIL_TRANSPORT: "resend" })).toThrow(/RESEND_API_KEY/);
    expect(() => configFromEnv({ EMAIL_FROM: "a@a.dev", EMAIL_TRANSPORT: "smtp" })).toThrow(/SMTP_HOST/);
    expect(() => configFromEnv({ EMAIL_FROM: "a@a.dev", EMAIL_TRANSPORT: "carrier-pigeon" })).toThrow(/EMAIL_TRANSPORT/);
    expect(() => configFromEnv({ EMAIL_FROM: "a@a.dev", QUOTA_HOURLY_CAP: "lots" })).toThrow(/QUOTA_HOURLY_CAP/);
  });

  it("enables magic via MAGIC_SECRET or MAGIC_ENABLED=true (reusing OTP_SECRET)", () => {
    const explicit = configFromEnv({ EMAIL_FROM: "a@a.dev", MAGIC_SECRET: "m", MAGIC_TTL_SECONDS: "300", MAGIC_PATH: "/signin" });
    expect(explicit.magic).toEqual({ secret: "m", ttlSeconds: 300, path: "/signin" });

    const reused = configFromEnv({ EMAIL_FROM: "a@a.dev", OTP_SECRET: "s", MAGIC_ENABLED: "true" });
    expect(reused.magic).toEqual({ secret: "s" });

    expect(configFromEnv({ EMAIL_FROM: "a@a.dev", OTP_SECRET: "s" }).magic).toBeUndefined();
    expect(configFromEnv({ EMAIL_FROM: "a@a.dev" }).magic).toBeUndefined();
  });
});

describe("sidecar/createEmailFromEnv", () => {
  it("creates a working client without Redis (in-memory OTP)", async () => {
    const client = await createEmailFromEnv({ EMAIL_FROM: "App <n@a.dev>", OTP_SECRET: "s" });
    try {
      const result = await client.otp.send({ to: "u@x.com" });
      expect(result.ok).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("explains the missing ioredis when OTP_REDIS_URL is set", async () => {
    await expect(
      createEmailFromEnv({ EMAIL_FROM: "App <n@a.dev>", OTP_SECRET: "s", OTP_REDIS_URL: "redis://localhost:6379" }),
    ).rejects.toThrow(/npm i ioredis/);
  });

  it("OTP_STORE=memory keeps it free even when a Redis URL is present", async () => {
    const client = await createEmailFromEnv({
      EMAIL_FROM: "App <n@a.dev>",
      OTP_SECRET: "s",
      OTP_STORE: "memory",
      OTP_REDIS_URL: "redis://localhost:6379",
    });
    try {
      expect((await client.otp.send({ to: "u@x.com" })).ok).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("picks up REDIS_URL as an alias for OTP_REDIS_URL (Railway/Render inject it)", async () => {
    await expect(
      createEmailFromEnv({ EMAIL_FROM: "App <n@a.dev>", OTP_SECRET: "s", REDIS_URL: "redis://localhost:6379" }),
    ).rejects.toThrow(/ioredis/);
  });

  it("ignores REDIS_URL when OTP is not configured", async () => {
    const client = await createEmailFromEnv({ EMAIL_FROM: "App <n@a.dev>", REDIS_URL: "redis://localhost:6379" });
    await client.close();
  });

  it("OTP_STORE=redis without a URL or OTP_SECRET fails with a clear error", async () => {
    await expect(
      createEmailFromEnv({ EMAIL_FROM: "App <n@a.dev>", OTP_SECRET: "s", OTP_STORE: "redis" }),
    ).rejects.toThrow(/OTP_REDIS_URL/);
    await expect(
      createEmailFromEnv({ EMAIL_FROM: "App <n@a.dev>", OTP_STORE: "redis", OTP_REDIS_URL: "redis://localhost:6379" }),
    ).rejects.toThrow(/OTP_SECRET/);
  });

  it("rejects an unknown OTP_STORE value", async () => {
    await expect(
      createEmailFromEnv({ EMAIL_FROM: "App <n@a.dev>", OTP_SECRET: "s", OTP_STORE: "sqlite" }),
    ).rejects.toThrow(/OTP_STORE/);
  });
});
