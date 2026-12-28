# mailkey

> Embeddable OTP + transactional email for Node.js. Free to use, five-minute setup, works on any host — including free tiers, serverless, and your own laptop.

`mailkey` is a **library** your backend imports directly. It handles the whole transactional-email lifecycle:

- ✉️ **Sending** via Resend, SendGrid, Postmark, AWS SES (HTTP APIs), any SMTP relay (Gmail/Brevo/your own MTA), or a console printer for dev
- 🔐 **OTP engine** — CSPRNG codes, HMAC-hashed storage, TTL, bounded attempts, resend cooldown, single-use semantics
- 🔗 **Magic links** — passwordless sign-in URLs with the same security model (HMAC-hashed tokens, single-use, TTL)
- 📬 **Webhook events** — bounce/complaint/delivered/open/click from Resend, SendGrid, SES and Postmark, normalized into one schema (signature-verified)
- 🍞 **Handlebars templates** with responsive builtin templates (OTP, welcome, password-reset) and automatic plain-text fallback
- 🛡 **Never throws** — every send returns a structured result, so a dead provider never crashes your app
- 🚦 **quotaGuard** — per-recipient cooldown + hourly cap so a runaway loop can't burn your free-tier quota

```bash
npm install mailkey
```

---

## Quick start (zero credentials)

The `console` transport prints every email to your terminal — the whole OTP flow works with no API keys, no DNS, no network:

```ts
import { createEmail } from "mailkey";

const email = createEmail({
  transport: { type: "console" },           // dev mode: prints instead of sending
  from: "MyApp <no-reply@myapp.com>",
  appName: "MyApp",
  otp: { secret: process.env.OTP_SECRET },  // any long random string
});

// Send a welcome email
await email.send({
  to: "user@example.com",
  subject: "Welcome",
  template: "welcome",
  data: { name: "Aisha", action_url: "https://myapp.com/start" },
});

// OTP flow
await email.otp.send({ to: "user@example.com" });                  // code lands in inbox (or console)
const check = await email.otp.verify({ to: "user@example.com", code: "481920" });
// → { valid: true }  |  { valid: false, reason: "invalid_code", attemptsLeft: 2 }
```

Try it right now, no install of providers needed:

```bash
npm run demo      # prints the mail + flows in the terminal
```

> **ESM-only.** mailkey ships as an ES module. From a CommonJS app, load it dynamically: `const { createEmail } = await import("mailkey");`

---

## Real delivery in one config line

### Resend (recommended for production & free tier)

Sign up at [resend.com](https://resend.com) (free tier: **100 emails/day**), verify your domain, get an API key.

```ts
const email = createEmail({
  transport: { type: "resend", apiKey: process.env.RESEND_API_KEY },
  from: "MyApp <no-reply@yourdomain.com>",  // must be on your verified domain
  appName: "MyApp",
  otp: { secret: process.env.OTP_SECRET },
});
```

Works on **every hosting platform** — including serverless (Vercel/Netlify), Railway, Render, Fly.io, Docker, and your own laptop. No inbound ports, no static IP needed.

### SMTP (Gmail app password, Brevo, Mailgun relay, or your own MTA)

```ts
const email = createEmail({
  transport: {
    type: "smtp",
    host: process.env.SMTP_HOST,     // e.g. smtp.gmail.com / smtp-relay.brevo.com / localhost
    port: 587,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  },
  from: "MyApp <no-reply@myapp.com>",
  otp: { secret: process.env.OTP_SECRET },
});
```

> ⚠️ **Gmail note:** sending from a personal Gmail works for dev/tests (`you@gmail.com` + app password), but the sender shows your Gmail address and deliverability is weak. For production use a verified domain with Resend/SES/your own MTA.

### Bring your own adapter

```ts
const email = createEmail({
  transport: { type: "custom", adapter: mySesAdapter },  // implements TransportAdapter
});
```

```ts
interface TransportAdapter {
  name: string;
  send(msg: OutgoingMessage): Promise<{ id?: string }>;
  close?(): Promise<void>;
}
```

---

## Free-tier cheat sheet: free now, switch later without code changes

Everything a developer needs to start is **₹0 and needs no signup**. Each row also shows the one env var that upgrades it later — `.env.example` ships in free mode by default (`cp .env.example .env` just works).

| Need | Free default (₹0) | Switch later (env only) |
|---|---|---|
| Dev delivery | `EMAIL_TRANSPORT=console` — unlimited, prints to terminal | `EMAIL_TRANSPORT=resend\|sendgrid\|postmark\|ses\|smtp` + provider key |
| Production delivery | Resend free 100/day · Brevo ~300/day · SendGrid ~100/day · Gmail SMTP ~500/day | `RESEND_API_KEY` (or the matching provider key) |
| OTP + magic-link storage | In-memory store (single process; resets on restart) | `OTP_REDIS_URL` or `REDIS_URL` → `RedisOtpStore` (Upstash free tier / Railway / `docker compose` Redis); `OTP_STORE=memory\|redis\|auto` |
| Per-IP flood protection | Built-in sidecar `RateLimiter` (in-process) · `express-rate-limit` for Express (free npm package) | `MAILKEY_RATE_LIMIT_MAX`, `MAILKEY_RATE_LIMIT_WINDOW_SECONDS`, `MAILKEY_TRUST_PROXY` |
| Runaway-quota protection | Built-in `quotaGuard` (per-recipient cooldown + hourly cap) | `QUOTA_PER_EMAIL_COOLDOWN_SECONDS`, `QUOTA_HOURLY_CAP` |
| Deliverability audit | `npx mailkey doctor <domain>` / `npm run doctor -- <domain>` | `--ip`, `--selector`, `--json` |
| Library | MIT, free forever | — |

### Provider pricing detail

| Option | Cost | Limit | Good for |
|---|---|---|---|
| Console transport | ₹0 | unlimited | dev / CI / trials |
| Gmail SMTP | ₹0 | ~500/day, own-Gmail sender | dev, tiny apps |
| Resend free tier | ₹0 | 100/day, your verified domain | production start |
| Brevo free tier | ₹0 | ~300/day | production start |
| SendGrid free tier | ₹0 | ~100/day | production start |
| Postmark | $ (trial 100/mo) | paid only long-term | deliverability nerds |
| AWS SES | ~$0.10 / 1000 emails | no daily cap | real scale |

The library is free forever (MIT). Actual delivery always rides on one of these providers' infrastructures — that's how inbox placement works. Start on console + in-memory, flip one env var at a time as you grow; nothing in your code changes.

### More providers (SendGrid / Postmark / SES)

```ts
// SendGrid (~100/day free) — no SDK, native fetch
transport: { type: "sendgrid", apiKey: process.env.SENDGRID_API_KEY }

// Postmark — the deliverability gold standard
transport: { type: "postmark", serverToken: process.env.POSTMARK_SERVER_TOKEN }

// AWS SES — cheapest at scale, zero-dependency SigV4 signing (node:crypto only)
transport: {
  type: "ses",
  region: "eu-central-1",
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
}
```

All four HTTP providers share the same fetch-based adapter contract, so switching is a one-line diff. Env-var users get them via `EMAIL_TRANSPORT=sendgrid|postmark|ses` (see `.env.example`).

---

## Deliverability pre-flight: `mailkey doctor`

Taking the "own IP" path (VPS + your own MTA)? Pre-flight your domain before you bet your reputation on it:

```bash
npx mailkey doctor yourdomain.com --ip 203.0.113.10
```

| Check | What it tells you |
|---|---|
| **SPF** | record exists, is single, has a sane `all` policy, stays under the 10-DNS-lookup limit |
| **DKIM** | public key discoverable at 14 common selectors (`--selector` for yours) |
| **DMARC** | policy exists and *enforces* (`p=quarantine`/`p=reject`, not monitoring-only `p=none`) |
| **PTR / rDNS** | reverse DNS set and forward-confirming to your IP (FCrDNS) |
| **Blocklists** | IP listed on Spamhaus ZEN / SpamCop / SORBS |
| **Port 25** | outbound SMTP reachable from the current network (usually blocked on clouds & home ISPs) |

Exit code is `1` when any check fails — scriptable in CI. `--json` gives machine-readable output. The companion guide is [`docs/DELIVERABILITY.md`](docs/DELIVERABILITY.md).

---

## HTTP sidecar: `mailkey serve` (use mailkey from any language)

Node not your backend's language? Run the sidecar as a small HTTP service and POST to it from PHP, Go, Python, whatever:

```bash
export EMAIL_FROM="MyApp <no-reply@yourdomain.com>"
export EMAIL_TRANSPORT=resend RESEND_API_KEY=re_xxx
export OTP_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
export MAILKEY_SIDECAR_TOKEN=$(openssl rand -hex 32)
npx mailkey serve                # listens on :8787
export MAGIC_ENABLED=true        # optional: enable passwordless links (reuses OTP_SECRET)
```

```bash
curl -X POST http://localhost:8787/otp/send \
  -H "Authorization: Bearer $MAILKEY_SIDECAR_TOKEN" -H "content-type: application/json" \
  -d '{"to":"user@example.com"}'

curl -X POST http://localhost:8787/otp/verify \
  -H "Authorization: Bearer $MAILKEY_SIDECAR_TOKEN" -H "content-type: application/json" \
  -d '{"to":"user@example.com","code":"481920"}'
```

| Route | Purpose | Status mapping |
|---|---|---|
| `POST /emails` | transactional send (`to, subject, template?, data?` or raw `html`) | `invalid_input`/`template_error` → 400, `rate_limited` → 429, `transport_failed` → 502 |
| `POST /otp/send` | generate + deliver a code | `otp_cooldown_active` → 429 |
| `POST /otp/verify` | verify a code (outcome is data, always 200) | — |
| `POST /magic/send` | passwordless sign-in link (needs `BASE_URL` + `MAGIC_ENABLED=true` or `MAGIC_SECRET`) | cooldown → 429 |
| `POST /magic/verify` | consume a link token → `{ valid, email }` | — |
| `GET /health` | liveness probe | — |

**Security model:** with `MAILKEY_SIDECAR_TOKEN` set, every request must carry `Authorization: Bearer <token>` (constant-time check). Without a token the sidecar binds `127.0.0.1` only — it never becomes an open relay by accident. In Docker, set the token and `MAILKEY_SIDECAR_BIND=0.0.0.0` (the bundled `docker-compose.yml` does this and wires `OTP_REDIS_URL` so OTPs survive container restarts).

**Rate limiting (free, zero dependencies):** the sidecar ships an in-process per-IP limiter — off by default, enabled with env:

```bash
export MAILKEY_RATE_LIMIT_MAX=120          # requests per IP per window
export MAILKEY_RATE_LIMIT_WINDOW_SECONDS=60
export MAILKEY_TRUST_PROXY=true            # behind Railway/Render/nginx: key by X-Forwarded-For
```

It runs in front of every route except `/health` (and before auth) and answers `429` with `error.code = "rate_limited"`. Programmatic use: `new RateLimiter({ windowMs, max })` or pass `rateLimit` to `startSidecar()`. For app-level logins, put your own limiter in front of the route too — `quotaGuard` + per-IP limiting is the double layer in the production example.

**Docker:**

```bash
cp .env.example .env    # add OTP_SECRET + MAILKEY_SIDECAR_TOKEN
docker compose up
```

---

## OTP: safety built in

| Guard | Behavior | Default |
|---|---|---|
| CSPRNG generation | `node:crypto.randomInt` — 6 digits | 6 |
| Hashed at rest | Only `HMAC-SHA256(secret, code)` is stored | — |
| Timing safety | Constant-time comparison | — |
| TTL | Code expires | 5 min |
| Bounded attempts | After N wrong codes the record is burned | 3 |
| Single-use | First successful verify deletes the code | — |
| Resend cooldown | Per recipient | 60 s |
| Constant finalize | `verify()` returns `{ valid, reason }` | — |
| Anti-enumeration | `otp.send()` never returns the code | — |

All of the above are configurable via `otp: { … }` in `createEmail()`.

### OTP storage backends

```ts
// dev / single process (default)
otp: { secret }                                // InMemoryOtpStore

// production — survives restarts, works across workers
import Redis from "ioredis";                   // npm install ioredis
otp: {
  secret,
  store: new RedisOtpStore(new Redis(process.env.REDIS_URL)),
}
```

**Env-driven switch (no code change):** `createEmailFromEnv()` and `mailkey serve` resolve the store from env — magic links reuse the same store too.

| Env | Effect |
|---|---|
| *(nothing set)* | `InMemoryOtpStore` — free, in-process (codes reset on restart) |
| `OTP_REDIS_URL` or `REDIS_URL` | `RedisOtpStore` automatically (Railway/Render inject `REDIS_URL`; Upstash uses `rediss://…`) |
| `OTP_STORE=memory` | force the free in-memory store even if a Redis URL exists |
| `OTP_STORE=redis` | require Redis (clear error if URL or `OTP_SECRET` is missing) |
| `OTP_STORE=auto` | default behavior above |

Free Redis paths: Upstash free tier, Railway's trial credit, or the bundled `docker compose` Redis. You only need `npm i ioredis` once you flip the switch.

**Why Redis matters on Railway/Render:** their auto-restarts/sleep cycles wipe in-process memory. A user who got a code before the restart would always hit "invalid OTP". With Redis, codes (and cooldowns and attempt counters) survive.

---

## Magic links (passwordless login)

```ts
const email = createEmail({
  transport: { type: "resend", apiKey: process.env.RESEND_API_KEY },
  from: "MyApp <no-reply@yourdomain.com>",
  baseUrl: "https://myapp.com",             // builds the link URL
  magic: { secret: process.env.OTP_SECRET }, // falls back to otp.secret
});

await email.magic.send({ to: "user@example.com" });        // "Sign in" mail with the URL
const result = await email.magic.verify({ token: urlToken });
// → { valid: true, email: "user@example.com" } | { valid: false, reason: "not_found" | "expired" }
```

The link lands on `{{baseUrl}}/auth/magic?token=…` (configurable via `magic.path`) — your route verifies the token server-side and logs the user in. Security model: 32 bytes of CSPRNG entropy, only `HMAC-SHA256(secret, token)` stored, single-use, 15-minute TTL, per-recipient resend cooldown. The token appears only in the email — never in an API result.

---

## Webhook events (bounces, complaints, delivery)

Point your provider's webhook at the sidecar (or call the parser yourself) and handle every provider with one event shape:

```ts
type EmailEvent = {
  type: "delivered" | "bounce" | "complaint" | "open" | "click" | "unsubscribed";
  email: string;
  provider: "resend" | "sendgrid" | "ses" | "postmark";
  messageId?: string;
  occurredAt: string;      // ISO 8601
  hard?: boolean;          // bounces: true = suppression-worthy
  reason?: string;
};
```

Sidecar route (verifies, normalizes, forwards):

```bash
# Resend (Svix HMAC), SendGrid (ECDSA), SES (SNS RSA-SHA1 — confirmations auto-visited),
# Postmark (protect the URL/token). Missing secrets fail CLOSED.
export MAILKEY_WEBHOOK_SECRET_RESEND=whsec_…          # from Resend dashboard
export MAILKEY_WEBHOOK_PUBLIC_KEY_SENDGRID="-----BEGIN PUBLIC KEY…"  # from SendGrid dashboard
export MAILKEY_WEBHOOK_FORWARD_URL=https://backend.dev/hooks/mailkey
npx mailkey serve

curl -X POST https://your-sidecar/webhooks/resend -d '{…provider payload…}'
# → 200 {"ok":true,"events":1,"forwarded":true}
```

Programmatic use: `parseWebhookEvents(provider, body)` + `verifyWebhookSignature(provider, headers, rawBody, { resendSecret?, sendgridPublicKey? })`.

---

## Deployment guide

### Rule of thumb

1. **Serverless (Vercel, Netlify…)?** → use the `resend` adapter (HTTP works everywhere; SMTP long-connections are unreliable there).
2. **Railway / Render / Fly.io first deploy?** → switch **OTP storage to Redis** with one env var — `OTP_REDIS_URL` (restarts wipe memory; the platform's `REDIS_URL` is picked up automatically).
3. **Own VPS (Hetzner/DO) + Docker?** → anything works, including your own MTA on `localhost:587` if you've done SPF/DKIM/DMARC/rDNS setup.

### Railway (free $5/mo credit)

- Plugin: Redis (one click)
- Env vars in the dashboard — no config file changes
- Recommended transport: `resend`

### Render

- Free tier **sleeps after 15 min idle** — every cold wake wipes in-memory state.
- → OTP **must** use Redis (Render's or Upstash free tier).

### Vercel / serverless

- → `resend` adapter only; OTP store **must** be `RedisOtpStore` (each invocation is a fresh process).

### Docker

A backend using mailkey is just a normal Node container:

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["node", "server.js"]
```

with `docker-compose.yml` for the Redis store:

```yaml
services:
  app:
    build: .
    env_file: .env
    ports: ["3000:3000"]
  redis:
    image: redis:alpine
```

### Laptop / home server as the server

Good news: sending email is **outbound only** — no inbound port, no static IP, no port-forwarding needed. Use the `resend` (or `smtp` port 587) adapter and it just works.

**Two honest warnings:**
- The laptop sleeping/off = OTP service down.
- The "own IP reputation" path (direct SMTP on port 25 from your own IP) does **not** work from home connections — ISPs block port 25, IPs are usually dynamic/CGNAT, and reputation starts at zero. That path is only viable on a dedicated VPS after SPF/DKIM/DMARC + rDNS + warm-up work (see the deliverability checklist in `docs/DELIVERABILITY.md`).

Run the same stack anywhere:

```bash
docker compose up
```

---

## API

### `createEmail(config: ClientConfig): EmailClient`

| Config field | Meaning |
|---|---|
| `transport` | `console` / `smtp` / `resend` / `sendgrid` / `postmark` / `ses` / `custom` |
| `from` | Default sender, e.g. `"MyApp <no-reply@myapp.com>"` |
| `appName` | Injected into templates as `{{app_name}}` |
| `otp` | `{ secret, length?, ttlSeconds?, maxAttempts?, cooldownSeconds?, store? }` |
| `magic` | `{ secret?, ttlSeconds?, cooldownSeconds?, path?, store? }` — needs `baseUrl` |
| `quotaGuard` | `{ perEmailCooldownSeconds?, hourlyCap? }` |
| `templatesDir` | Folder of `.hbs` files to override/add templates |
| `baseUrl` | Injected as `{{base_url}}` into templates |

### `email.send(input: MessageInput): Promise<SendResult>`

```ts
//  send() NEVER throws:
type SendResult = { ok: true; id: string; }
                | { ok: false; error: { code; message; retryable } };
```

### `email.otp.send({ to, appName?, data? }): Promise<SendResult>`

Generates + stores a hashed code and delivers the OTP email. Cooldown to the same recipient returns `{ ok: false, error: { code: "otp_cooldown_active", retryable: true } }`.

### `email.otp.verify({ to, code }): Promise<VerifyResult>`

```ts
type VerifyResult =
  | { valid: true }
  | { valid: false; reason: "not_found" | "expired" | "too_many_attempts" | "invalid_code" | "missing_code";
      attemptsLeft?: number };
```

### Templates

Builtins: `otp`, `welcome`, `password-reset`. Override by placing same-named `.hbs` files in your `templatesDir`:

```hbs
{{!-- templatesDir/my-template.hbs --}}
<h1>Hi {{user_name}},</h1>
<p>Your code: {{otp_code}}</p>
```

Every render automatically produces a plain-text fallback from the HTML.

---

## Examples

- [`examples/express-otp.ts`](examples/express-otp.ts) — a complete drop-in login route (send-OTP → verify → JWT) using Express.
- [`examples/express-otp-production.ts`](examples/express-otp-production.ts) — free-first, env-switchable production setup: in-memory → Redis OTP store via `OTP_REDIS_URL`, per-IP rate limiting **plus** mailkey's `quotaGuard` (both env-tunable), and anti-enumeration verify responses.

## Scripts

| Command | Does |
|---|---|
| `npm run demo` | Console-transport walkthrough (no credentials) |
| `npm test` | 127 vitest tests |
| `npm run build` | emits `dist/` |
| `npm run typecheck` | strict TS |
| `npx mailkey doctor …` | Deliverability pre-flight CLI (shipped since 0.2.0) |
| `npm run doctor -- yourdomain.com` | Same pre-flight from a repo checkout (no publish/build needed) |

## Roadmap

- ~~v2: HTTP sidecar API + official Docker image~~ → **shipped in 0.3.0** (`mailkey serve` + Dockerfile/docker-compose)
- ~~v2: AWS SES, SendGrid, Postmark adapters~~ → **shipped in 0.3.0** (zero-SDK HTTP transports)
- ~~v1.x: `doctor` CLI~~ → **shipped in 0.2.0** (`npx mailkey doctor`)
- ~~v3: bounced/delivered webhooks + magic links~~ → **shipped in 0.4.0**

## License

MIT
