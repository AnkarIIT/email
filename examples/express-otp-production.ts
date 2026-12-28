/**
 * Production-grade OTP login with mailkey — the three hardening layers:
 *
 *   1. express-rate-limit → per-IP flood protection (stops the flood BEFORE mailkey sees it)
 *   2. mailkey quotaGuard → per-recipient cooldown + hourly cap (inside mailkey, double layer)
 *   3. RedisOtpStore      → codes survive restarts & work across workers (Railway/Render/Docker)
 *
 * Install: npm i express express-rate-limit mailkey ioredis
 * Run:     EMAIL_TRANSPORT=resend RESEND_API_KEY=re_xxx \
 *          EMAIL_FROM="MyApp <no-reply@yourdomain.com>" \
 *          OTP_SECRET=$(openssl rand -hex 32) \
 *          OTP_REDIS_URL=redis://localhost:6379 \
 *          npx tsx examples/express-otp-production.ts
 */
import express from "express";
import { rateLimit } from "express-rate-limit";
import Redis from "ioredis";
import { createEmail, RedisOtpStore } from "mailkey";

const app = express();
app.use(express.json());

// ── mailkey: Redis store + quotaGuard ────────────────────────────────────────
const email = createEmail({
  transport: { type: "resend", apiKey: process.env.RESEND_API_KEY! },
  from: process.env.EMAIL_FROM!,
  appName: "MyApp",
  otp: {
    secret: process.env.OTP_SECRET!, // openssl rand -hex 32
    cooldownSeconds: 60,
    // Restart-safe, multi-worker storage — without this, a platform restart
    // invalidates every code that was issued before it (README: "OTP storage").
    store: new RedisOtpStore(new Redis(process.env.OTP_REDIS_URL ?? "redis://localhost:6379")),
  },
  quotaGuard: {
    perEmailCooldownSeconds: 60, // belt: mailkey-level per-recipient cooldown
    hourlyCap: 100, // braces: a runaway loop can't burn the provider quota
  },
});

// ── layer 1: per-IP flood protection (before mailkey sees anything) ─────────
const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10, // 10 OTP requests per IP per 15 min
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many OTP requests from this address. Try again later." },
});

const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30, // code guessing is bounded by mailkey anyway (3 attempts/code)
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
