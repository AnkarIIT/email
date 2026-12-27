/**
 * doctor — deliverability pre-flight checks for "own IP" senders.
 * Companion to docs/DELIVERABILITY.md: run it before you bet your
 * reputation on a VPS + Postfix path.
 */

export type CheckStatus = "pass" | "warn" | "fail" | "info";

export interface CheckResult {
  /** Stable machine id, e.g. "spf", "dmarc", "blocklist". */
  id: string;
  /** Short human title, e.g. "SPF record". */
  title: string;
  status: CheckStatus;
  /** What was found (the evidence). */
  detail: string;
  /** What to do about it, when the status is not a clean pass. */
  fix?: string;
}

/**
 * The DNS/network surface doctor needs. Injectable so tests (and
 * exotic hosts) can supply their own resolver.
 */
export interface DoctorDeps {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
  resolveA(name: string): Promise<string[]>;
  reverse(ip: string): Promise<string[]>;
  connectPort(
    host: string,
    port: number,
    timeoutMs?: number,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface DoctorOptions {
  /** Domain whose DNS records are audited, e.g. "myapp.com". */
  domain: string;
  /** Sending IP — enables PTR/FCrDNS and DNS blocklist checks. */
  ip?: string;
  /** SMTP host for the port-25 probe. Defaults to the domain's primary MX. */
  smtpHost?: string;
  /** Extra DKIM selectors to probe (beyond the built-in common list). */
  selectors?: string[];
  /** Dependency overrides (tests, custom resolvers). */
  deps?: Partial<DoctorDeps>;
}

export interface DoctorReport {
  domain: string;
  results: CheckResult[];
  /** 0 = no failures, 1 = at least one failure (warnings don't fail). */
  exitCode: number;
}
