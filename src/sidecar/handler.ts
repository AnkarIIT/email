import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { EmailClient, SendResult } from "../core/types.js";

export interface SidecarOptions {
  client: EmailClient;
  /** When set, requests must present `Authorization: Bearer <token>`. */
  token?: string | null;
  /** Request body cap. Default 256 KiB. */
  maxBodyBytes?: number;
}

export interface SidecarRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  /** Raw body (already read by the server adapter). */
  body: string | null;
}

export interface SidecarResponse {
  status: number;
  json: unknown;
}

const MAX_BODY_BYTES = 256 * 1024;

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

    // Auth: required whenever a token is configured.
    if (options.token) {
      const presented = bearerTokenOf(request.headers.authorization);
      if (!presented || !tokenMatches(presented, options.token)) {
        return errorResponse(401, "unauthorized", "Missing or invalid Authorization: Bearer token.");
      }
    }

    if (method === "GET" && path === "/health") {
      return { status: 200, json: { ok: true, service: "mailkey-sidecar", version: sidecarVersion() } };
    }

    if (method !== "POST") {
      return errorResponse(405, "method_not_allowed", `${method} is not supported here; use POST (or GET /health).`);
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
      default:
        return errorResponse(404, "not_found", `Unknown route ${path}. Routes: /health, /emails, /otp/send, /otp/verify.`);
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
