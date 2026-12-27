import { defaultDoctorDeps } from "./dns.js";
import { checkBlocklists } from "./blocklist.js";
import { checkDkim } from "./dkim.js";
import { checkDmarc } from "./dmarc.js";
import { checkPort25, checkPtr } from "./network.js";
import { checkSpf } from "./spf.js";
import type { CheckResult, DoctorDeps, DoctorOptions, DoctorReport } from "./types.js";

/** Wraps a check so one crash never aborts the whole report. */
function guard(id: string, title: string): (job: Promise<CheckResult>) => Promise<CheckResult> {
  return (job) =>
    job.catch((err: unknown) => ({
      id,
      title,
      status: "fail" as const,
      detail: `check crashed: ${err instanceof Error ? err.message : String(err)}`,
    }));
}

/**
 * Runs every deliverability check for a domain and aggregates the
 * results. Checks run in parallel; a failure in one DNS lookup never
 * hides the other findings.
 */
export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const deps: DoctorDeps = { ...defaultDoctorDeps(), ...options.deps };
  const { domain, ip, smtpHost, selectors } = options;

  const jobs: Promise<CheckResult>[] = [
    guard("spf", "SPF record")(checkSpf(deps, domain)),
    guard("dmarc", "DMARC policy")(checkDmarc(deps, domain)),
    guard("dkim", "DKIM keys")(checkDkim(deps, domain, selectors)),
  ];

  if (ip) {
    jobs.push(guard("blocklist", "Blocklists")(checkBlocklists(deps, ip)));
    jobs.push(guard("ptr", "PTR / rDNS")(checkPtr(deps, ip)));
  }

  // Port-25 probe target: explicit --host, else the primary MX, else the apex.
  let target = smtpHost ?? null;
  if (!target) {
    try {
      const mx = await deps.resolveMx(domain);
      target = mx.sort((a, b) => a.priority - b.priority)[0]?.exchange ?? domain;
    } catch {
      target = domain;
    }
  }
  jobs.push(guard("port25", "Port 25")(checkPort25(deps, target)));

  const results = await Promise.all(jobs);
  const exitCode = results.some((r) => r.status === "fail") ? 1 : 0;
  return { domain, results, exitCode };
}
