import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { handleSidecarRequest, type SidecarOptions } from "./handler.js";

export interface StartSidecarOptions extends SidecarOptions {
  /** Listen port. Default 8787. */
  port?: number;
  /**
   * Bind address. Default: loopback when no token is configured
   * (never expose an unauthenticated relay), all interfaces otherwise.
   */
  bind?: string;
  /** Behind Railway/Render/nginx: key the rate limiter by X-Forwarded-For. */
  trustProxy?: boolean;
}

export interface SidecarHandle {
  port: number;
  close(): Promise<void>;
}

/**
 * Reads the whole body. On overflow the stream is drained (never
 * destroyed mid-request) and `tooLarge` is reported, so the 413 can
 * still be written on a healthy connection.
 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<{ body: string; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => resolve({ body: Buffer.concat(chunks).toString("utf8"), tooLarge: size > maxBytes }));
    req.on("error", reject);
  });
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string | undefined {
  if (trustProxy) {
    const header = req.headers["x-forwarded-for"];
    const raw = Array.isArray(header) ? header[0] : header;
    const first = raw?.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? undefined;
}

/**
 * Starts the mailkey sidecar on a real HTTP server. Keeps the
 * never-throws contract: every request gets a JSON response.
 */
export function startSidecar(options: StartSidecarOptions): Promise<SidecarHandle> {
  const maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
  const trustProxy = options.trustProxy ?? false;
  const server: Server = createServer((req, res) => {
    void (async () => {
      const { body, tooLarge } = await readBody(req, maxBodyBytes);
      if (tooLarge) {
        res.writeHead(413, { "content-type": "application/json", connection: "close" });
        res.end(
          JSON.stringify({
            ok: false,
            error: { code: "payload_too_large", message: `body exceeds ${maxBodyBytes} bytes`, retryable: false },
          }),
        );
        return;
      }

      const out = await handleSidecarRequest(options, {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
        ip: clientIp(req, trustProxy),
      });
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.json));
    })().catch((err) => {
      // Absolute last resort — the contract is a JSON answer, always.
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: { code: "internal", message: err instanceof Error ? err.message : String(err), retryable: true },
        }),
      );
    });
  });

  const bind = options.bind ?? (options.token ? "0.0.0.0" : "127.0.0.1");
  const port = options.port ?? 8787;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, () => {
      const address = server.address() as AddressInfo;
      resolve({
        port: address.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
