import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { EmailClient, SendResult } from "../core/types.js";
import { parseWebhookEvents } from "../webhooks/parse.js";
import { verifyWebhookSignature } from "../webhooks/verify.js";
import type { EmailEvent, WebhookProvider, WebhookVerifyOptions } from "../webhooks/types.js";
import { RateLimiter, type RateLimitOptions } from "./rate-limit.js";

const WEBHOOK_PROVIDERS: readonly WebhookProvider[] = ["resend", "sendgrid", "ses", "postmark"];

export interface SidecarOptions {
  client: EmailClient;
  /** When set, requests must present `Authorization: Bearer <token>`. */
  token?: string | null;
  /** Request body cap. Default 256 KiB. */
  maxBodyBytes?: number;
  /** Per-provider webhook signature secrets/keys. Missing ones fail closed. */
  webhookVerify?: WebhookVerifyOptions;
  /** Receives normalized events from POST /webhooks/:provider. */
  onWebhookEvent?: (events: EmailEvent[]) => void | Promise<void>;
  /** Optional normalized-event sink (e.g. your backend or a queue). */
  webhookForwardUrl?: string;
  /** Optional in-process per-IP rate limit (zero-dependency, free). Off when omitted. */
  rateLimit?: RateLimitOptions;
}

export interface SidecarRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  /** Raw body (already read by the server adapter). */
  body: string | null;
  /** Client IP when known (set by the HTTP server adapter). Used for rate limiting. */
  ip?: string;
}

export interface SidecarResponse {
  status: number;
  json: unknown;
}

const MAX_BODY_BYTES = 256 * 1024;

/** One limiter per SidecarOptions object, recreated if its config changes. */
const rateLimiters = new WeakMap<SidecarOptions, { signature: string; limiter: RateLimiter }>();

function rateLimiterFor(options: SidecarOptions): RateLimiter | null {
  const config = options.rateLimit;
  if (!config) return null;
  const signature = `${config.windowMs}:${config.max}`;
  const existing = rateLimiters.get(options);
  if (existing && existing.signature === signature) return existing.limiter;
  const limiter = new RateLimiter(config);
  rateLimiters.set(options, { signature, limiter });
  return limiter;
}

interface ApiError {
  code: string;
  message: string;
  retryable: boolean;
}

/** HTTP status for a structured SendResult error. */
function statusForError(error: ApiError): number {
  switch (error.code) {
    case "invalid_input":
    case "template_error":
      return 400;
    case "rate_limited":
    case "otp_cooldown_active":
      return 429;
    case "transport_failed":
      return 502;
    default:
      return 500;
  }
}

function sendResultToResponse(result: SendResult): SidecarResponse {
  if (result.ok) return { status: 200, json: { ok: true, id: result.id } };
  return {
    status: statusForError(result.error),
    json: { ok: false, error: { code: result.error.code, message: result.error.message, retryable: result.error.retryable } },
  };
}

function errorResponse(status: number, code: string, message: string, retryable = false): SidecarResponse {
  return { status, json: { ok: false, error: { code, message, retryable } } };
}

function bearerTokenOf(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(.+)$/i.exec(raw ?? "");
  return match ? match[1] : null;
}

/** Constant-time token comparison (hashes first to equalise length). */
function tokenMatches(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Pure sidecar router: request in, JSON response out. No node:http here —
 * the server adapter feeds parsed requests; tests call this directly.
 * Contract: never throws (last-resort mapping is 500 internal).
 */
export async function handleSidecarRequest(options: SidecarOptions, request: SidecarRequest): Promise<SidecarResponse> {
  try {
    const path = request.url.split("?")[0] ?? "/";
    const method = request.method.toUpperCase();
    const isHealth = method === "GET" && path === "/health";

    // Per-IP flood protection runs before auth so brute-force and garbage
    // traffic are both capped. Health probes are never limited.
    if (!isHealth) {
      const limiter = rateLimiterFor(options);
      if (limiter) {
        const decision = limiter.check(request.ip ?? "unknown");
        if (!decision.allowed) {
          return {
            status: 429,
            json: {
              ok: false,
              error: {
                code: "rate_limited",
                message: `Too many requests — try again in ${decision.retryAfterSeconds}s.`,
                retryable: true,
              },
              retryAfterSeconds: decision.retryAfterSeconds,
            },
          };
        }
      }
    }

    // Auth: required whenever a token is configured.
    if (options.token) {
      const presented = bearerTokenOf(request.headers.authorization);
      if (!presented || !tokenMatches(presented, options.token)) {
        return errorResponse(401, "unauthorized", "Missing or invalid Authorization: Bearer token.");
      }
    }

    if (isHealth) {
      return { status: 200, json: { ok: true, service: "mailkey-sidecar", version: sidecarVersion() } };
    }

    if (method !== "POST") {
      return errorResponse(405, "method_not_allowed", `${method} is not supported here; use POST (or GET /health).`);
    }

    // Webhooks verify signatures over the RAW body — before any JSON parsing.
    if (path.startsWith("/webhooks/")) {
      return handleWebhook(options, path, request.headers, request.body ?? "");
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : {};
    } catch {
      return errorResponse(400, "invalid_json", "Request body is not valid JSON.");
    }

    switch (path) {
      case "/emails": {
        const result = await options.client.send({
          to: asRecipients(parsed.to),
          subject: asString(parsed.subject) ?? "",
          ...(typeof parsed.template === "string" ? { template: parsed.template } : {}),
          ...(isRecord(parsed.data) ? { data: parsed.data } : {}),
          ...(typeof parsed.html === "string" ? { html: parsed.html } : {}),
          ...(typeof parsed.text === "string" ? { text: parsed.text } : {}),
          ...(typeof parsed.from === "string" ? { from: parsed.from } : {}),
          ...(typeof parsed.replyTo === "string" ? { replyTo: parsed.replyTo } : {}),
        });
        return sendResultToResponse(result);
      }
      case "/otp/send": {
        try {
          const result = await options.client.otp.send({
            to: asString(parsed.to) ?? "",
            ...(typeof parsed.appName === "string" ? { appName: parsed.appName } : {}),
            ...(isRecord(parsed.data) ? { data: parsed.data } : {}),
          });
          return sendResultToResponse(result);
        } catch (err) {
          if (err instanceof Error && err.message.includes("OTP is not enabled")) {
            return errorResponse(503, "otp_disabled", "The sidecar was started without OTP_SECRET — OTP endpoints are disabled.", false);
          }
          throw err;
        }
      }
      case "/otp/verify": {
        try {
          const result = await options.client.otp.verify({
            to: asString(parsed.to) ?? "",
            code: asString(parsed.code) ?? "",
          });
          // Verification outcome is data, not a transport error: always 200.
          return { status: 200, json: { valid: result.valid, ...(result.reason ? { reason: result.reason } : {}), ...(result.attemptsLeft !== undefined ? { attemptsLeft: result.attemptsLeft } : {}) } };
        } catch (err) {
          if (err instanceof Error && err.message.includes("OTP is not enabled")) {
            return errorResponse(503, "otp_disabled", "The sidecar was started without OTP_SECRET — OTP endpoints are disabled.", false);
          }
          throw err;
        }
      }
      case "/magic/send":
      case "/magic/verify": {
        if (!options.client.magic) {
          return errorResponse(503, "magic_disabled", "The sidecar was started without magic config — magic endpoints are disabled.", false);
        }
        if (path === "/magic/send") {
          const result = await options.client.magic.send({
            to: asString(parsed.to) ?? "",
            ...(typeof parsed.appName === "string" ? { appName: parsed.appName } : {}),
            ...(isRecord(parsed.data) ? { data: parsed.data } : {}),
          });
          return sendResultToResponse(result);
        }
        const outcome = await options.client.magic.verify({ token: asString(parsed.token) ?? "" });
        return { status: 200, json: outcome };
      }
      default:
        return errorResponse(
          404,
          "not_found",
          `Unknown route ${path}. Routes: /health, /emails, /otp/send, /otp/verify, /magic/send, /magic/verify.`,
        );
    }
  } catch (err) {
    return errorResponse(
      500,
      "internal",
      `Unhandled sidecar error: ${err instanceof Error ? err.message : String(err)}`,
      true,
    );
  }
}

// -- small coercers ----------------------------------------------------------

/**
 * POST /webhooks/:provider — verify signature over the raw body, parse
 * into normalized events, then fan out to the onWebhookEvent callback
 * and/or the forward URL. Never throws.
 */
async function handleWebhook(
  options: SidecarOptions,
  path: string,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
): Promise<SidecarResponse> {
  const provider = path.slice("/webhooks/".length);
  if (!WEBHOOK_PROVIDERS.includes(provider as WebhookProvider)) {
    return errorResponse(404, "not_found", `Unknown webhook provider "${provider}". Providers: ${WEBHOOK_PROVIDERS.join(", ")}.`);
  }

  const verification = await verifyWebhookSignature(provider as WebhookProvider, headers, rawBody, options.webhookVerify ?? {});
  if (!verification.ok) {
    return errorResponse(401, "webhook_signature_invalid", verification.reason);
  }

  // SES events ride on SNS: a one-time GET to SubscribeURL confirms the subscription.
  if (provider === "ses") {
    try {
      const envelope = JSON.parse(rawBody) as { Type?: string; SubscribeURL?: string };
      if (envelope.Type === "SubscriptionConfirmation" && typeof envelope.SubscribeURL === "string") {
        try {
          await fetch(envelope.SubscribeURL);
        } catch (err) {
          return errorResponse(502, "sns_confirmation_failed", `Visiting SubscribeURL failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
        return { status: 200, json: { ok: true, confirmed: true } };
      }
    } catch {
      // Malformed JSON falls through to the parser for a proper 400.
    }
  }

  let events: EmailEvent[];
  try {
    events = parseWebhookEvents(provider as WebhookProvider, JSON.parse(rawBody));
  } catch (err) {
    return errorResponse(400, "webhook_parse_error", err instanceof Error ? err.message : String(err));
  }

  if (options.onWebhookEvent) {
    try {
      await options.onWebhookEvent(events);
    } catch {
      // A broken handler must not fail the provider's delivery.
    }
  }

  let forwarded = false;
  if (options.webhookForwardUrl) {
    try {
      await fetch(options.webhookForwardUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider, events }),
      });
      forwarded = true;
    } catch {
      // Forwarding is best-effort; the provider already got its 200.
    }
  }

  return { status: 200, json: { ok: true, events: events.length, ...(forwarded ? { forwarded: true } : {}) } };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asRecipients(value: unknown): string | string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return asString(value) ?? "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sidecarVersion(): string {
  // Resolved from package.json of the installed package (works in dist and src).
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}
