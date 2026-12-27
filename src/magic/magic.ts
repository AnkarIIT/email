import { randomBytes } from "node:crypto";
import type {
  MagicApi,
  MagicConfig,
  MagicSendInput,
  MagicVerifyInput,
  MagicVerifyResult,
  OTPStore,
  OtpRecord,
  SendResult,
} from "../core/types.js";
import { hashOtp } from "../otp/hash.js";
import { normalize as normalizeEmail } from "../otp/otp.js";

export const MAGIC_KEY_PREFIX = "mailkey:magic:";
export const MAGIC_COOLDOWN_KEY_PREFIX = "mailkey:magic:cooldown:";

const DEFAULTS = {
  ttlSeconds: 900,
  cooldownSeconds: 60,
  path: "/auth/magic",
} as const;

export interface MagicEngineDeps {
  sendMail(input: { to: string; subject: string; html: string; text: string }): Promise<SendResult>;
  templates: {
    render(input: { template: string; subject: string; data?: Record<string, unknown> }): {
      subject: string;
      html: string;
      text: string;
    };
  };
  defaultStore: OTPStore;
  defaultAppName: string;
  /** Client-level baseUrl — links cannot be built without it. */
  baseUrl?: string;
}

/**
 * Passwordless login links with the same security model as OTP codes:
 *  - 32 bytes of CSPRNG entropy (unguessable — no attempt counter needed)
 *  - Only HMAC-SHA256(secret, token) is stored, keyed BY the hash, so
 *    verify(token) resolves the identity from the record itself
 *  - Single-use (deleted on first successful verify), TTL-bounded
 *  - Per-recipient resend cooldown; the token never leaves the email body
 */
export class MagicLinkEngine implements MagicApi {
  private readonly store: OTPStore;
  private readonly secret: string;
  private readonly config: { ttlSeconds: number; cooldownSeconds: number; path: string };

  constructor(config: MagicConfig & { secret: string }, private readonly deps: MagicEngineDeps) {
    this.config = {
      ttlSeconds: config.ttlSeconds ?? DEFAULTS.ttlSeconds,
      cooldownSeconds: config.cooldownSeconds ?? DEFAULTS.cooldownSeconds,
      path: config.path ?? DEFAULTS.path,
    };
    this.secret = config.secret;
    this.store = config.store ?? deps.defaultStore;
  }

  async send(input: MagicSendInput): Promise<SendResult> {
    const email = normalizeEmail(input.to);
    const baseUrl = this.deps.baseUrl?.replace(/\/+$/, "");
    if (!baseUrl) {
      return {
        ok: false,
        error: {
          code: "invalid_input",
          message: 'magic.send() needs createEmail({ baseUrl: "https://yourapp.com" }) to build the link URL.',
          retryable: false,
        },
      };
    }

    const cooldownKey = `${MAGIC_COOLDOWN_KEY_PREFIX}${email}`;
    const cooling = await this.store.get(cooldownKey);
    if (cooling) {
      return {
        ok: false,
        error: {
          code: "otp_cooldown_active",
          message: `A magic link was sent to ${email} recently. Wait ${this.config.cooldownSeconds}s before requesting again.`,
          retryable: true,
        },
      };
    }

    const token = randomBytes(32).toString("base64url");
    const hash = hashOtp(token, this.secret);
    const key = `${MAGIC_KEY_PREFIX}${hash}`;
    const record: OtpRecord = {
      hash,
      email,
      expiresAt: Date.now() + this.config.ttlSeconds * 1000,
      attemptsLeft: 1, // single-use by construction; kept for store-shape parity
    };
    await this.store.set(key, record, this.config.ttlSeconds);
    await this.store.set(cooldownKey, record, this.config.cooldownSeconds);

    const magicUrl = `${baseUrl}${this.config.path}?token=${token}`;
    const rendered = this.deps.templates.render({
      template: "magic-link",
      subject: "Your sign-in link",
      data: {
        magic_url: magicUrl,
        ttl_minutes: Math.max(1, Math.round(this.config.ttlSeconds / 60)),
        app_name: input.appName ?? this.deps.defaultAppName,
        ...(input.data ?? {}),
      },
    });

    // The token appears only in the email body — never in this result.
    return this.deps.sendMail({
      to: email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  }

  async verify(input: MagicVerifyInput): Promise<MagicVerifyResult> {
    if (!input.token) return { valid: false, reason: "missing_token" };

    const hash = hashOtp(input.token, this.secret);
    const key = `${MAGIC_KEY_PREFIX}${hash}`;
    const record = await this.store.get(key);
    if (!record || !record.email) {
      return { valid: false, reason: "not_found" };
    }
    if (record.expiresAt <= Date.now()) {
      await this.store.delete(key);
      return { valid: false, reason: "expired" };
    }

    // Single use: consume the link.
    await this.store.delete(key);
    return { valid: true, email: record.email };
  }
}
