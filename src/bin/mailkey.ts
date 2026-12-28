#!/usr/bin/env node
/**
 * mailkey CLI — `mailkey doctor` pre-flights a domain for deliverability
 * (SPF/DKIM/DMARC, PTR, blocklists, port 25). See docs/DELIVERABILITY.md.
 */
import { readFileSync } from "node:fs";
import { CliUsageError, parseDoctorArgs } from "../doctor/cli-args.js";
import type { DoctorCliArgs } from "../doctor/cli-args.js";
import { renderReport } from "../doctor/report.js";
import { runDoctor } from "../doctor/run.js";
import type { RateLimitOptions } from "../sidecar/rate-limit.js";

const USAGE = `mailkey — embeddable OTP + transactional email

Usage:
  mailkey doctor <domain> [options]
  mailkey serve [options]

Options:
  --ip <address>       sending IP — enables PTR and blocklist checks
  --host <host>        SMTP host for the port-25 probe (default: primary MX)
  --selector <name>    extra DKIM selector to probe (repeatable)
  --json               machine-readable output
  -h, --help           this help
  --version            print version

Examples:
  mailkey doctor myapp.com
  mailkey doctor myapp.com --ip 203.0.113.10 --selector s1
  mailkey serve --port 8787        # HTTP sidecar (POST /emails, /otp/*)
`;

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

try {
  const args = parseDoctorArgs(process.argv.slice(2));
  if (args.help || (args.command === null && args.domain === null && !args.version)) {
    console.log(USAGE);
    process.exit(args.help ? 0 : 1);
  }
  if (args.version) {
    console.log(version());
    process.exit(0);
  }

  // ---- serve: HTTP sidecar -------------------------------------------------
  if (args.command === "serve") {
    await serveCommand(args);
  } else if (args.command === "doctor" && args.domain) {
    const report = await runDoctor({
      domain: args.domain,
      ip: args.ip,
      smtpHost: args.smtpHost,
      selectors: args.selectors,
    });
    console.log(args.json ? JSON.stringify(report, null, 2) : renderReport(report));
    process.exit(report.exitCode);
  } else {
    console.error(`Error: expected "mailkey doctor <domain>" or "mailkey serve".`);
    console.error("Run `mailkey --help` for usage.");
    process.exit(1);
  }
} catch (err) {
  if (err instanceof CliUsageError) {
    console.error(`Error: ${err.message}`);
    console.error("Run `mailkey --help` for usage.");
    process.exit(1);
  }
  throw err;
}

/** Runs until SIGINT/SIGTERM. Validating env vars is part of startup. */
async function serveCommand(args: DoctorCliArgs): Promise<void> {
  const { configFromEnv } = await import("../core/env-config.js");
  const { startSidecar } = await import("../sidecar/server.js");
  const { createEmailFromEnv } = await import("../core/env-config.js");
  const client = await createEmailFromEnv();
  const token = process.env.MAILKEY_SIDECAR_TOKEN ?? null;
  const port = args.port ? Number(args.port) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    console.error(`Error: --port must be an integer between 1 and 65535, got "${args.port}".`);
    process.exit(1);
  }
  const bind = args.bind ?? process.env.MAILKEY_SIDECAR_BIND ?? (token ? "0.0.0.0" : "127.0.0.1");
  const rateLimit = parseRateLimitEnv(process.env);
  const trustProxy = process.env.MAILKEY_TRUST_PROXY === "true";
  const handle = await startSidecar({
    client,
    token,
    port,
    bind,
    ...(rateLimit ? { rateLimit } : {}),
    trustProxy,
    webhookVerify: {
      ...(process.env.MAILKEY_WEBHOOK_SECRET_RESEND ? { resendSecret: process.env.MAILKEY_WEBHOOK_SECRET_RESEND } : {}),
      ...(process.env.MAILKEY_WEBHOOK_PUBLIC_KEY_SENDGRID ? { sendgridPublicKey: process.env.MAILKEY_WEBHOOK_PUBLIC_KEY_SENDGRID } : {}),
    },
    webhookForwardUrl: process.env.MAILKEY_WEBHOOK_FORWARD_URL,
    onWebhookEvent: (events) => {
      for (const event of events) {
        const hardness = event.hard === undefined ? "" : event.hard ? " (hard)" : " (soft)";
        console.log(`[mailkey] webhook ${event.provider}/${event.type}${hardness}: ${event.email}`);
      }
    },
  });
  const host = bind;
  console.log(
    `[mailkey] sidecar listening on http://${host}:${handle.port} — auth ${token ? "enabled (Bearer token)" : "DISABLED, bound to loopback only"}`,
  );
  console.log("[mailkey] routes: GET /health · POST /emails · POST /otp/send · POST /otp/verify · POST /magic/send · POST /magic/verify");
  console.log(
    `[mailkey] rate limit: ${rateLimit ? `${rateLimit.max} req/${Math.round(rateLimit.windowMs / 1000)}s per IP` : "off (set MAILKEY_RATE_LIMIT_MAX to enable)"}`,
  );
  const shutdown = async (signal: string) => {
    console.log(`\n[mailkey] ${signal} received — closing sidecar…`);
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

/**
 * MAILKEY_RATE_LIMIT_MAX (+ optional MAILKEY_RATE_LIMIT_WINDOW_SECONDS,
 * default 60) → in-process per-IP limiter config. Unset = disabled.
 */
function parseRateLimitEnv(env: Record<string, string | undefined>): RateLimitOptions | undefined {
  const maxRaw = env.MAILKEY_RATE_LIMIT_MAX;
  if (!maxRaw) return undefined;
  const max = Number(maxRaw);
  if (!Number.isInteger(max) || max < 1) {
    console.error(`Error: MAILKEY_RATE_LIMIT_MAX must be a positive integer, got "${maxRaw}".`);
    process.exit(1);
  }
  const windowRaw = env.MAILKEY_RATE_LIMIT_WINDOW_SECONDS ?? "60";
  const windowSeconds = Number(windowRaw);
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    console.error(`Error: MAILKEY_RATE_LIMIT_WINDOW_SECONDS must be a positive number, got "${windowRaw}".`);
    process.exit(1);
  }
  return { max, windowMs: Math.round(windowSeconds * 1000) };
}
