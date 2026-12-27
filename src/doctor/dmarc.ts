import type { CheckResult, DoctorDeps } from "./types.js";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * DMARC: the record must exist and actually enforce something.
 * p=none is monitoring — spoofed mail still lands in inboxes.
 */
export async function checkDmarc(deps: DoctorDeps, domain: string): Promise<CheckResult> {
  let chunks: string[][];
  try {
    chunks = await deps.resolveTxt(`_dmarc.${domain}`);
  } catch (err) {
    return {
      id: "dmarc",
      title: "DMARC policy",
      status: "fail",
      detail: `No DMARC record at _dmarc.${domain} (${errorMessage(err)}).`,
      fix: `Add TXT at _dmarc.${domain}: "v=DMARC1; p=quarantine; rua=mailto:dmarc@${domain}".`,
    };
  }

  const records = chunks.map((c) => c.join("")).filter((t) => t.toLowerCase().startsWith("v=dmarc1"));
  if (records.length === 0) {
    return {
      id: "dmarc",
      title: "DMARC policy",
      status: "fail",
      detail: `No DMARC policy found at _dmarc.${domain}.`,
      fix: `Add TXT at _dmarc.${domain}: "v=DMARC1; p=quarantine; rua=mailto:dmarc@${domain}".`,
    };
  }

  const record = records[0];
  const policy = /;\s*p=([a-z]+)/i.exec(record)?.[1]?.toLowerCase() ?? null;
  const rua = /;\s*rua=([^;\s]+)/i.exec(record)?.[1] ?? null;

  if (!policy) {
    return {
      id: "dmarc",
      title: "DMARC policy",
      status: "fail",
      detail: `${record} — missing the p= tag, which makes the record invalid.`,
      fix: 'Add "p=quarantine" (or p=reject) to the record.',
    };
  }
  if (policy === "none") {
    return {
      id: "dmarc",
      title: "DMARC policy",
      status: "warn",
      detail: `${record} — p=none only monitors; spoofed mail still reaches inboxes.`,
      fix: "Once aggregate reports (rua) look clean, move to p=quarantine, then p=reject.",
    };
  }

  const ruaNote = rua ? "" : " · consider adding rua= for aggregate reports";
  return {
    id: "dmarc",
    title: "DMARC policy",
    status: "pass",
    detail: `${record} · enforcing (p=${policy})${ruaNote}`,
  };
}
