import type { CheckResult, DoctorDeps } from "./types.js";

/**
 * Selectors probed when the user doesn't name one. Covers the common
 * providers from the README (Resend, Brevo, Google Workspace, Zoho…).
 */
export const COMMON_DKIM_SELECTORS = [
  "s1",
  "s2",
  "selector1",
  "selector2",
  "google",
  "default",
  "dkim",
  "k1",
  "mail",
  "resend",
  "brevo",
  "smtp",
  "zoho",
  "protonmail",
] as const;

/**
 * DKIM: doctor can't know your selector, so it probes common ones.
 * A miss is a warning (not a failure) — the key may live elsewhere;
 * re-run with --selector <name> to check yours.
 */
export async function checkDkim(
  deps: DoctorDeps,
  domain: string,
  extraSelectors?: string[],
): Promise<CheckResult> {
  const selectors = [...new Set([...(extraSelectors ?? []), ...COMMON_DKIM_SELECTORS])];
  const found: string[] = [];

  await Promise.all(
    selectors.map(async (selector) => {
      try {
        const chunks = await deps.resolveTxt(`${selector}._domainkey.${domain}`);
        if (chunks.length > 0) found.push(selector);
      } catch {
        // NXDOMAIN / no record → selector not configured, which is fine.
      }
    }),
  );

  if (found.length === 0) {
    return {
      id: "dkim",
      title: "DKIM keys",
      status: "warn",
      detail: `No DKIM public key found at ${selectors.length} common selectors.`,
      fix: "Publish your key at <selector>._domainkey.<domain>, then re-run with --selector <name>.",
    };
  }
  return {
    id: "dkim",
    title: "DKIM keys",
    status: "pass",
    detail: `Public key found at selector(s): ${found.sort().join(", ")}.`,
  };
}
