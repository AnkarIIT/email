import { describe, expect, it } from "vitest";
import { createEmail } from "../src/core/mailer.js";
import { MAGIC_COOLDOWN_KEY_PREFIX, MAGIC_KEY_PREFIX } from "../src/magic/magic.js";
import { InMemoryOtpStore } from "../src/otp/store/in-memory.js";
import type { EmailClient, OutgoingMessage, OtpRecord } from "../src/core/types.js";

// Capture transport: grabs the rendered text so tests can extract the token.
function capturingClient(config: Record<string, unknown>): { client: EmailClient; last: () => OutgoingMessage | null } {
  let captured: OutgoingMessage | null = null;
  const client = createEmail({
    ...config,
    transport: {
      type: "custom",
      adapter: {
        name: "capture",
        async send(msg: OutgoingMessage) {
          captured = msg;
          return { id: "cap-1" };
        },
      },
    },
  }) as EmailClient;
  return { client, last: () => captured };
}

function tokenOf(text: string | undefined): string {
  const match = /token=([A-Za-z0-9_-]+)/.exec(text ?? "");
  if (!match) throw new Error(`no token in email text: ${text}`);
  return match[1];
}

describe("magic/engine", () => {
  it("sends a link, then verify resolves the identity from the token alone", async () => {
    const { client, last } = capturingClient({
      from: "T <n@t.dev>",
      appName: "MagicApp",
      baseUrl: "https://app.dev",
      magic: { secret: "magic-secret" },
    });
    const magic = client.magic!;
    const sent = await magic.send({ to: "User@Example.Com" });
    expect(sent.ok).toBe(true);

    const text = last()?.text ?? "";
    expect(text).toContain("https://app.dev/auth/magic?token=");
    expect(text).toContain("15 minutes"); // default TTL 900s
    const token = tokenOf(text);

    const wrong = await magic.verify({ token: "nope" });
    expect(wrong).toEqual({ valid: false, reason: "not_found" });

    const right = await magic.verify({ token });
    expect(right).toEqual({ valid: true, email: "user@example.com" });

    const reused = await magic.verify({ token });
    expect(reused).toEqual({ valid: false, reason: "not_found" }); // single use
  });

  it("honours custom ttl and path, reports expired after the deadline", async () => {
    /** A store that ignores the TTL hint — reaches the engine's defensive expiry check. */
    class NoTtlStore {
      private readonly entries = new Map<string, OtpRecord>();
      async set(key: string, value: OtpRecord): Promise<void> {
        this.entries.set(key, value);
      }
      async get(key: string): Promise<OtpRecord | null> {
        return this.entries.get(key) ?? null;
      }
      async delete(key: string): Promise<void> {
        this.entries.delete(key);
      }
    }
    const { client, last } = capturingClient({
      from: "T <n@t.dev>",
      baseUrl: "https://app.dev",
      magic: { secret: "s", ttlSeconds: 0, path: "/login", store: new NoTtlStore() as never },
    });
    const magic = client.magic!;
    await magic.send({ to: "a@b.dev" });
    expect(last()?.text).toContain("https://app.dev/login?token=");
    const token = tokenOf(last()?.text);
    // The store kept the record past its deadline → engine reports expired…
    expect(await magic.verify({ token })).toMatchObject({ valid: false, reason: "expired" });
    // …and consumed the record, so the retry is not_found.
    expect(await magic.verify({ token })).toMatchObject({ valid: false, reason: "not_found" });
  });

  it("enforces the per-recipient resend cooldown", async () => {
    const { client } = capturingClient({
      from: "T <n@t.dev>",
      baseUrl: "https://app.dev",
      magic: { secret: "s", cooldownSeconds: 60 },
    });
    const magic = client.magic!;
    expect((await magic.send({ to: "a@b.dev" })).ok).toBe(true);
    const again = await magic.send({ to: "a@b.dev" });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe("otp_cooldown_active");
  });

  it("returns a structured error (never throws) without baseUrl", async () => {
    const { client } = capturingClient({ from: "T <n@t.dev>", magic: { secret: "s" } });
    const result = await client.magic!.send({ to: "a@b.dev" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("invalid_input");
      expect(result.error.message).toContain("baseUrl");
    }
  });

  it("falls back to otp.secret when magic has none, and secrets are not interchangeable", async () => {
    const { client, last } = capturingClient({
      from: "T <n@t.dev>",
      baseUrl: "https://app.dev",
      otp: { secret: "shared-secret" },
      magic: {},
    });
    await client.magic!.send({ to: "a@b.dev" });
    const token = tokenOf(last()?.text);
    expect(await client.magic!.verify({ token })).toMatchObject({ valid: true });

    // A different secret must not validate the same token.
    const other = createEmail({
      from: "T <n@t.dev>",
      baseUrl: "https://app.dev",
      transport: { type: "custom", adapter: { name: "x", async send() { return {}; } } },
      magic: { secret: "other-secret" },
    });
    expect(await other.magic!.verify({ token })).toMatchObject({ valid: false, reason: "not_found" });
  });

  it("magic config without any secret fails loudly at createEmail", () => {
    expect(() =>
      capturingClient({ from: "T <n@t.dev>", magic: {} }),
    ).toThrow(/magic links need a secret/);
  });

  it("magic works without an otp config at all (no OTP warning path)", async () => {
    const store = new InMemoryOtpStore();
    const { client, last } = capturingClient({
      from: "T <n@t.dev>",
      baseUrl: "https://app.dev",
      magic: { secret: "only-magic" },
      store,
    });
    expect(client.otp).toBeDefined();
    await client.magic!.send({ to: "a@b.dev" });
    const token = tokenOf(last()?.text);
    expect(await client.magic!.verify({ token })).toEqual({ valid: true, email: "a@b.dev" });
    // The link record was consumed; only the cooldown entry remains.
    const keys = store.keys();
    expect(keys.filter((k) => k.startsWith(MAGIC_KEY_PREFIX) && !k.startsWith(MAGIC_COOLDOWN_KEY_PREFIX)).length).toBe(0);
    expect(keys.length).toBe(1);
    expect(keys[0].startsWith(MAGIC_COOLDOWN_KEY_PREFIX)).toBe(true);
  });
});
