import type { CheckResult, DoctorDeps } from "./types.js";

/** DNS blocklists probed (DNSBL over A-records, reversed-octets form). */
export const DNSBL_LISTS = ["zen.spamhaus.org", "bl.spamcop.net", "dnsbl.sorbs.net"] as const;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Blocklists: a listed IP tanks deliverability for everything it sends.
 * Spamhaus refuses queries that arrive via public resolvers (8.8.8.8,
 * 1.1.1.1) with 127.255.255.x answers — surfaced as "info", not a pass.
 */
export async function checkBlocklists(deps: DoctorDeps, ip: string): Promise<CheckResult> {
  const reversed = ip.split(".").reverse().join(".");
  const listed: string[] = [];
  const clean: string[] = [];
  const refused: string[] = [];

  await Promise.all(
    DNSBL_LISTS.map(async (list) => {
      try {
        const answers = await deps.resolveA(`${reversed}.${list}`);
        const relevant = answers.filter((a) => a.startsWith("127."));
        if (relevant.length > 0 && relevant.every((a) => a.startsWith("127.255.255."))) {
          refused.push(list); // Spamhaus public-resolver refusal
        } else if (relevant.length > 0) {
          listed.push(`${list} (${relevant.join(", ")})`);
        } else {
          clean.push(list);
        }
      } catch {
        clean.push(list); // NXDOMAIN / SERVFAIL → not listed
      }
    }),
  );

  if (listed.length > 0) {
    return {
      id: "blocklist",
      title: "Blocklists",
      status: "fail",
      detail: `IP ${ip} is LISTED on ${listed.join("; ")}.`,
      fix: "Investigate the cause (open relay, compromised app), then request delisting with the operator.",
    };
  }

  const refusalNote = refused.length > 0 ? ` · ${refused.join(", ")} refused the query` : "";
  if (refused.length === DNSBL_LISTS.length) {
    return {
      id: "blocklist",
      title: "Blocklists",
      status: "info",
      detail: `All ${DNSBL_LISTS.length} DNSBLs refused the query${refusalNote}.`,
      fix: "Public resolvers (8.8.8.8/1.1.1.1) are refused by Spamhaus — verify manually at check.spamhaus.org.",
    };
  }
  return {
    id: "blocklist",
    title: "Blocklists",
    status: "pass",
    detail: `IP ${ip} not listed on ${clean.length}/${DNSBL_LISTS.length} DNSBLs${refusalNote}.`,
  };
}
