import { promises as dns } from "node:dns";
import { createConnection } from "node:net";
import type { DoctorDeps } from "./types.js";

/**
 * Default doctor dependencies on top of node:dns + node:net.
 * Zero third-party dependencies — the CLI must run anywhere npx runs.
 */
export function defaultDoctorDeps(): DoctorDeps {
  return {
    async resolveTxt(name) {
      return dns.resolveTxt(name);
    },
    async resolveMx(name) {
      const records = await dns.resolveMx(name);
      return records.map((r) => ({ exchange: r.exchange, priority: r.priority }));
    },
    async resolveA(name) {
      return dns.resolve4(name);
    },
    async reverse(ip) {
      return dns.reverse(ip);
    },
    connectPort(host, port, timeoutMs = 5000) {
      return new Promise((resolve) => {
        let settled = false;
        const socket = createConnection({ host, port });
        const finish = (result: { ok: true } | { ok: false; error: string }) => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve(result);
        };
        socket.setTimeout(timeoutMs, () =>
          finish({ ok: false, error: `no answer within ${timeoutMs}ms (port filtered or host unreachable)` }),
        );
        socket.once("connect", () => finish({ ok: true }));
        socket.once("error", (err: Error) => finish({ ok: false, error: err.message }));
      });
    },
  };
}
