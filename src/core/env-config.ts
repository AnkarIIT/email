import { createEmail } from "./mailer.js";
import { RedisOtpStore, type RedisLikeClient } from "../otp/store/redis.js";
import type { ClientConfig, EmailClient } from "./types.js";

function required(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  if (!value) throw new Error(`[mailkey] Missing required env var ${key}.`);
  return value;
}

function optionalInt(env: Record<string, string | undefined>, key: string): number | undefined {
  const raw = env[key];
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`[mailkey] ${key} must be a non-negative number, got "${raw}".`);
  return parsed;
}

/**
 * Builds a ClientConfig from environment variables (mirrors .env.example):
 *
 *   EMAIL_TRANSPORT=console|resend|smtp
 *   RESEND_API_KEY / SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASS SMTP_SECURE
 *   EMAIL_FROM, APP_NAME, BASE_URL, TEMPLATES_DIR
 *   OTP_SECRET (+ OTP_LENGTH, OTP_TTL_SECONDS, OTP_MAX_ATTEMPTS, OTP_COOLDOWN_SECONDS)
 *   QUOTA_PER_EMAIL_COOLDOWN_SECONDS, QUOTA_HOURLY_CAP
 */
export function configFromEnv(env: Record<string, string | undefined> = process.env): ClientConfig {
  const transportKind = env.EMAIL_TRANSPORT ?? "console";
  let transport: ClientConfig["transport"];

  switch (transportKind) {
    case "resend":
      transport = { type: "resend", apiKey: required(env, "RESEND_API_KEY") };
      break;
    case "sendgrid":
      transport = { type: "sendgrid", apiKey: required(env, "SENDGRID_API_KEY") };
      break;
    case "postmark":
      transport = {
        type: "postmark",
        serverToken: required(env, "POSTMARK_SERVER_TOKEN"),
        ...(env.POSTMARK_MESSAGE_STREAM ? { messageStream: env.POSTMARK_MESSAGE_STREAM } : {}),
      };
      break;
    case "ses":
      transport = {
        type: "ses",
        region: required(env, "AWS_REGION"),
        accessKeyId: required(env, "AWS_ACCESS_KEY_ID"),
        secretAccessKey: required(env, "AWS_SECRET_ACCESS_KEY"),
        ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
      };
      break;
    case "smtp": {
      const auth = env.SMTP_USER && env.SMTP_PASS ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined;
      transport = {
        type: "smtp",
        host: required(env, "SMTP_HOST"),
        port: optionalInt(env, "SMTP_PORT") ?? 587,
        secure: env.SMTP_SECURE === "true",
        ...(auth ? { auth } : {}),
      };
      break;
    }
    case "console":
      transport = { type: "console" };
      break;
    default:
      throw new Error(
        `[mailkey] EMAIL_TRANSPORT must be console, resend, sendgrid, postmark, ses or smtp — got "${transportKind}".`,
      );
  }

  const otp =
    env.OTP_SECRET
      ? {
          secret: env.OTP_SECRET,
          ...(optionalInt(env, "OTP_LENGTH") !== undefined ? { length: optionalInt(env, "OTP_LENGTH") } : {}),
          ...(optionalInt(env, "OTP_TTL_SECONDS") !== undefined ? { ttlSeconds: optionalInt(env, "OTP_TTL_SECONDS") } : {}),
          ...(optionalInt(env, "OTP_MAX_ATTEMPTS") !== undefined ? { maxAttempts: optionalInt(env, "OTP_MAX_ATTEMPTS") } : {}),
          ...(optionalInt(env, "OTP_COOLDOWN_SECONDS") !== undefined ? { cooldownSeconds: optionalInt(env, "OTP_COOLDOWN_SECONDS") } : {}),
        }
      : undefined;

  const quotaGuard =
    env.QUOTA_PER_EMAIL_COOLDOWN_SECONDS || env.QUOTA_HOURLY_CAP
      ? {
          ...(optionalInt(env, "QUOTA_PER_EMAIL_COOLDOWN_SECONDS") !== undefined
            ? { perEmailCooldownSeconds: optionalInt(env, "QUOTA_PER_EMAIL_COOLDOWN_SECONDS") }
            : {}),
          ...(optionalInt(env, "QUOTA_HOURLY_CAP") !== undefined ? { hourlyCap: optionalInt(env, "QUOTA_HOURLY_CAP") } : {}),
        }
      : undefined;

  // Magic links: enable via MAGIC_SECRET, or set MAGIC_ENABLED=true to reuse OTP_SECRET.
  const magicSecret = env.MAGIC_SECRET ?? (env.MAGIC_ENABLED === "true" ? env.OTP_SECRET : undefined);
  const magic = magicSecret
    ? {
        secret: magicSecret,
        ...(optionalInt(env, "MAGIC_TTL_SECONDS") !== undefined ? { ttlSeconds: optionalInt(env, "MAGIC_TTL_SECONDS") } : {}),
        ...(optionalInt(env, "MAGIC_COOLDOWN_SECONDS") !== undefined
          ? { cooldownSeconds: optionalInt(env, "MAGIC_COOLDOWN_SECONDS") }
          : {}),
        ...(env.MAGIC_PATH ? { path: env.MAGIC_PATH } : {}),
      }
    : undefined;

  return {
    transport,
    from: required(env, "EMAIL_FROM"),
    appName: env.APP_NAME,
    baseUrl: env.BASE_URL,
    templatesDir: env.TEMPLATES_DIR,
    ...(otp ? { otp } : {}),
    ...(quotaGuard ? { quotaGuard } : {}),
    ...(magic ? { magic } : {}),
  };
}

/**
 * configFromEnv + createEmail in one step, with production wiring.
 *
 * OTP/magic storage is env-driven so dev stays free (in-memory, zero infra)
 * and production can switch to Redis with one variable — no code change:
 *
 *   OTP_STORE=auto|memory|redis   (default auto: Redis iff a URL is set)
 *   OTP_REDIS_URL=... or REDIS_URL=...  (Railway/Render inject REDIS_URL)
 *
 * ioredis is an optional peer dependency — a clear error tells the user
 * to install it instead of a cryptic import failure.
 */
export async function createEmailFromEnv(env: Record<string, string | undefined> = process.env): Promise<EmailClient> {
  const config = configFromEnv(env);
  const storeMode = (env.OTP_STORE ?? "auto").toLowerCase();
  if (storeMode !== "auto" && storeMode !== "memory" && storeMode !== "redis") {
    throw new Error(`[mailkey] OTP_STORE must be auto, memory or redis — got "${env.OTP_STORE}".`);
  }
  if (storeMode === "redis" && !config.otp) {
    throw new Error("[mailkey] OTP_STORE=redis requires OTP_SECRET to be set.");
  }

  const redisUrl = env.OTP_REDIS_URL ?? env.REDIS_URL;
  const wantsRedis = storeMode === "redis" || (storeMode === "auto" && Boolean(redisUrl));
  if (wantsRedis && config.otp) {
    if (!redisUrl) {
      throw new Error("[mailkey] OTP_STORE=redis requires OTP_REDIS_URL (or REDIS_URL) to be set.");
    }
    const moduleName = "ioredis";
    let RedisCtor: new (url: string) => RedisLikeClient;
    try {
      const mod = (await import(moduleName)) as { default: new (url: string) => RedisLikeClient };
      RedisCtor = mod.default;
    } catch {
      throw new Error("[mailkey] Redis store requested (OTP_REDIS_URL/REDIS_URL) but ioredis is not installed — run `npm i ioredis`.");
    }
    config.otp = { ...config.otp, store: new RedisOtpStore(new RedisCtor(redisUrl)) };
  }
  return createEmail(config);
}
