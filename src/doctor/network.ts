import type { CheckResult, DoctorDeps } from "./types.js";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * PTR / rDNS: missing PTR = instant spam classification. The PTR must
 * also forward-confirm (its hostname resolves back to the same IP).
 */
export async function checkPtr(deps: DoctorDeps, ip: string): Promise<CheckResult> {
  let names: string[];
  try {
    names = await deps.reverse(ip);
  } catch (err) {
    return {
      id: "ptr",
      title: "PTR / rDNS",
      status: "fail",
      detail: `Reverse DNS lookup failed for ${ip}: ${errorMessage(err)}.`,
      fix: "Set the PTR record in your VPS provider's panel to a hostname like mail.<yourdomain>.",
    };
  }
  if (names.length === 0) {
    return {
      id: "ptr",
      title: "PTR / rDNS",
      status: "fail",
      detail: `No PTR (reverse DNS) record for ${ip} — instant spam classification.`,
      fix: "Set the PTR record in your VPS provider's panel to a hostname like mail.<yourdomain>.",
    };
  }

  const ptr = names[0];
  try {
    const addresses = await deps.resolveA(ptr);
    if (addresses.includes(ip)) {
      return {
        id: "ptr",
        title: "PTR / rDNS",
        status: "pass",
        detail: `PTR ${ptr} forward-confirms to ${ip}.`,
      };
    }
    return {
      id: "ptr",
      title: "PTR / rDNS",
      status: "warn",
      detail: `PTR ${ptr} does not forward-confirm to ${ip} (resolved: ${addresses.join(", ") || "nothing"}).`,
      fix: "The PTR hostname should resolve back to the same IP (FCrDNS).",
    };
  } catch (err) {
    return {
      id: "ptr",
      title: "PTR / rDNS",
      status: "warn",
      detail: `PTR exists (${ptr}) but does not resolve: ${errorMessage(err)}.`,
      fix: "Point the PTR hostname at an A record matching the IP.",
    };
  }
}

/**
 * Port 25: outbound SMTP reachability of the target MTA. Blocked here
 * is normal for home ISPs and default cloud configs — a warning with
 * the unblock path, not a hard failure (HTTP providers need no 25).
 */
export async function checkPort25(deps: DoctorDeps, host: string): Promise<CheckResult> {
  const result = await deps.connectPort(host, 25, 5000);
  if (result.ok) {
    return {
      id: "port25",
      title: "Port 25",
      status: "pass",
      detail: `Outbound port 25 reachable at ${host} — direct SMTP is possible from this network.`,
    };
  }
  return {
    id: "port25",
    title: "Port 25",
    status: "warn",
    detail: `Port 25 to ${host}: ${result.error}.`,
    fix: "Cloud providers block port 25 by default (request an unblock) and home ISPs always do — relay via 587 or use an HTTP provider like Resend.",
  };
}
