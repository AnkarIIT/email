import type { CheckResult, DoctorDeps } from "./types.js";

export type SpfAll = "+" | "-" | "~" | "?";

export interface SpfRecord {
  record: string;
  /** Qualifier of the trailing `all` mechanism; null when absent. */
  all: SpfAll | null;
  /** Target of a `redirect=` modifier, when present (policy delegation). */
  redirect: string | null;
  /** DNS-lookup-consuming mechanisms (include/a/mx/ptr/exists/redirect). */
  lookupCount: number;
  hasIp4: boolean;
  hasIp6: boolean;
}

/** Parses an `v=spf1 …` record into the parts doctor judges. */
export function parseSpf(record: string): SpfRecord {
  const terms = record.trim().split(/\s+/).slice(1); // drop "v=spf1"
  let all: SpfAll | null = null;
  let redirect: string | null = null;
  let lookupCount = 0;
  let hasIp4 = false;
  let hasIp6 = false;

  for (const raw of terms) {
    const term = raw.replace(/^[+\-~?]/, ""); // strip mechanism qualifier
    if (term === "all") {
      all = (raw[0] === "+" || raw[0] === "-" || raw[0] === "~" || raw[0] === "?" ? raw[0] : "+");
    } else if (term.startsWith("ip4:")) {
      hasIp4 = true;
    } else if (term.startsWith("ip6:")) {
      hasIp6 = true;
    } else if (term.startsWith("redirect=")) {
      redirect = term.slice("redirect=".length);
      lookupCount++;
    } else if (/^(include:|exists:)/.test(term) || /^(a|mx|ptr)([:/]|$)/.test(term)) {
      lookupCount++;
    }
  }
  return { record, all, redirect, lookupCount, hasIp4, hasIp6 };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * SPF: exactly one record, sane `all` policy, and within the RFC 7208
 * 10-DNS-lookup limit (receivers must treat more as a permanent error).
 */
export async function checkSpf(deps: DoctorDeps, domain: string): Promise<CheckResult> {
  let chunks: string[][];
  try {
    chunks = await deps.resolveTxt(domain);
  } catch (err) {
    return {
      id: "spf",
      title: "SPF record",
      status: "fail",
      detail: `DNS lookup for ${domain} failed: ${errorMessage(err)}`,
      fix: "Make sure the domain resolves, then publish a TXT record at the apex.",
    };
  }

  const records = chunks.map((c) => c.join("")).filter((t) => t.toLowerCase().startsWith("v=spf1"));
  if (records.length === 0) {
    return {
      id: "spf",
      title: "SPF record",
      status: "fail",
      detail: `No SPF record found on ${domain}.`,
      fix: 'Publish a TXT record at the apex, e.g. "v=spf1 mx a ip4:YOUR_VPS_IP ~all".',
    };
  }
  if (records.length > 1) {
    return {
      id: "spf",
      title: "SPF record",
      status: "fail",
      detail: `${records.length} SPF records on ${domain} — receivers must treat this as a permanent error.`,
      fix: "Merge them into exactly one v=spf1 record.",
    };
  }

  const spf = parseSpf(records[0]);
  const suffix = ` · ${spf.lookupCount} DNS lookup${spf.lookupCount === 1 ? "" : "s"}`;

  if (spf.lookupCount > 10) {
    return {
      id: "spf",
      title: "SPF record",
      status: "fail",
      detail: `${spf.record}${suffix} — exceeds the 10-lookup limit (RFC 7208).`,
      fix: "Flatten includes into ip4:/ip6: entries or remove unused includes.",
    };
  }
  if (spf.all === "+") {
    return {
      id: "spf",
      title: "SPF record",
      status: "fail",
      detail: `${spf.record}${suffix} — "+all" lets any server on the internet send as your domain.`,
      fix: "Replace +all with ~all (softfail) or -all (hardfail).",
    };
  }
  if (spf.all === null && spf.redirect) {
    return {
      id: "spf",
      title: "SPF record",
      status: "info",
      detail: `${spf.record}${suffix} — policy delegated via redirect=${spf.redirect}.`,
      fix: `Audit the target record (${spf.redirect}) as well: it must exist and end with ~all or -all.`,
    };
  }
  if (spf.all === null) {
    return {
      id: "spf",
      title: "SPF record",
      status: "warn",
      detail: `${spf.record}${suffix} — no "all" mechanism, so the policy is undefined.`,
      fix: "End the record with ~all.",
    };
  }
  if (spf.lookupCount > 8) {
    return {
      id: "spf",
      title: "SPF record",
      status: "warn",
      detail: `${spf.record}${suffix} — close to the 10-lookup limit.`,
      fix: "Approaching the limit; flatten includes before adding more providers.",
    };
  }
  const allDesc = spf.all === "~" ? "~all (softfail)" : spf.all === "-" ? "-all (hardfail)" : "?all (neutral)";
  return {
    id: "spf",
    title: "SPF record",
    status: "pass",
    detail: `${spf.record}${suffix} · ${allDesc}`,
  };
}
