/**
 * Production-grade OTP login with mailkey — FREE by default, env-switchable later.
 *
 *   Layer              Free default (zero env)               Production (one env var)
 *   ─────────────────────────────────────────────────────────────────────────────────────────
 *   transport          console (prints to terminal)          EMAIL_TRANSPORT=resend RESEND_API_KEY=re_…
 *   OTP store          InMemoryOtpStore (free, in-process)   OTP_REDIS_URL=redis://… (or auto REDIS_URL)
 *                                                             → Upstash free tier / Railway / Render Redis
 *   per-IP flood       express-rate-limit (free npm pkg)     tune RATE_LIMIT_* env vars below
 *   per-recipient      mailkey quotaGuard (free, built in)   tune QUOTA_* env vars (defaults shown below)
 *
 * Install: npm i express express-rate-limit mailkey
 * (install `ioredis` only when you flip on OTP_REDIS_URL: npm i ioredis)
 *
 * Run (free, local):   EMAIL_FROM="MyApp <no-reply@myapp.com>" OTP_SECRET=dev-secret \
 *                      npx tsx examples/express-otp-production.ts
 * Run (production):    EMAIL_TRANSPORT=resend RESEND_API_KEY=re_xxx \
 *                      OTP_REDIS_URL=redis://localhost:6379 \
 *                      EMAIL_FROM="MyApp <no-reply@yourdomain.com>" \
 *                      OTP_SECRET=$(openssl rand -hex 32) \
 *                      npx tsx examples/express-otp-production.ts
 *
 * Nothing below hardcodes a provider or a store — swap transports, storage,
 * and limits from the dashboard/env without touching this file.
 */
import express from "express";
import { rateLimit } from "express-rate-limit";
import { createEmailFromEnv } from "mailkey";

const app = express();
app.use(express.json());

// ── mailkey: env-driven transport + store + quotaGuard ───────────────────────
// Free defaults, overridable from env:
//   - QUOTA_* below turn on the built-in per-recipient cooldown + hourly cap
//     (override either value from env; e.g. QUOTA_HOURLY_CAP=250).
//   - No OTP_REDIS_URL → in-memory store (free). Set it (or let the platform
//     inject REDIS_URL) → RedisOtpStore, restart-safe & multi-worker.
const email = await createEmailFromEnv({
  QUOTA_PER_EMAIL_COOLDOWN_SECONDS: "60", // belt: mailkey-level per-recipient cooldown
  QUOTA_HOURLY_CAP: "100", // braces: a runaway loop can't burn the provider quota
  ...process.env,
});

// ── layer 1: per-IP flood protection (before mailkey sees anything) ─────────
const positive = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const windowMs = positive(process.env.RATE_LIMIT_WINDOW_SECONDS, 15 * 60) * 1000;

const otpLimiter = rateLimit({
  windowMs,
  limit: positive(process.env.RATE_LIMIT_OTP_MAX, 10), // 10 OTP requests per IP per 15 min
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many OTP requests from this address. Try again later." },
});

const verifyLimiter = rateLimit({
  windowMs,
  limit: positive(process.env.RATE_LIMIT_VERIFY_MAX, 30), // code guessing is bounded by mailkey anyway (3 attempts/code)
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many verification attempts. Try again later." },
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

app.post("/auth/otp", otpLimiter, async (req, res) => {
  const to = String(req.body?.email ?? "");
  if (!EMAIL_RE.test(to)) {
    return res.status(400).json({ ok: false, error: "A valid email is required." });
  }
  const result = await email.otp.send({ to });
  if (!result.ok) {
    const status = result.error.code === "otp_cooldown_active" || result.error.code === "rate_limited" ? 429 : 400;
    return res.status(status).json(result);
  }
  res.json({ ok: true }); // never echo more than the client needs
});

app.post("/auth/verify", verifyLimiter, async (req, res) => {
  const to = String(req.body?.email ?? "");
  const code = String(req.body?.code ?? "");
  const result = await email.otp.verify({ to, code });
  if (!result.valid) {
    // One identical answer for every failure reason — don't leak whether the
    // code was wrong, expired or burned (anti-enumeration).
    return res.status(401).json({ error: "Invalid or expired code." });
  }
  // `to` is now verified as the owner of that inbox.
  // TODO: issue your JWT / session cookie here.
  res.json({ ok: true });
});

app.listen(3000, () => console.log("OTP login API on :3000"));
