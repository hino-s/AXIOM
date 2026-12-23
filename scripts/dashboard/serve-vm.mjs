// Trusted static server for the AXIOM dashboard on the VM (Experiment 11). Serves only the page the
// trusted renderer wrote (SITE/index.html) and a health check. The page cannot run scripts or load
// anything (CSP), the browser reloads it every REFRESH seconds (Refresh header), and nothing but
// GET/HEAD of "/" and "/healthz" is answered.
//   SITE=<dir> PORT=8090 HOST=0.0.0.0 REFRESH=30 node scripts/dashboard/serve-vm.mjs
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const securityHeaders = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
};

/** @param {{ site: string, refreshSeconds?: number, staleAfterMs?: number, now?: () => number }} options */
export function createSiteServer({
  site,
  refreshSeconds = 30,
  staleAfterMs = 5 * 60_000,
  now = Date.now,
}) {
  return createServer(async (req, res) => {
    // Absolute-form targets such as `http://[/` make URL throw: answer 400, never reject.
    let path;
    try {
      path = new URL(req.url ?? "/", "http://dashboard.invalid").pathname;
    } catch {
      res
        .writeHead(400, { ...securityHeaders, "Content-Type": "text/plain; charset=utf-8" })
        .end("bad request");
      return;
    }
    const head = req.method === "HEAD";
    if (req.method !== "GET" && !head) {
      res.writeHead(405, { ...securityHeaders, Allow: "GET, HEAD" }).end();
      return;
    }
    try {
      if (path === "/healthz") {
        const { mtime } = await stat(join(site, "index.html"));
        const body = JSON.stringify({
          ok: now() - mtime.getTime() < staleAfterMs,
          renderedAt: mtime.toISOString(),
        });
        res
          .writeHead(200, { ...securityHeaders, "Content-Type": "application/json" })
          .end(head ? undefined : body);
        return;
      }
      if (path !== "/") {
        res
          .writeHead(404, { ...securityHeaders, "Content-Type": "text/plain; charset=utf-8" })
          .end(head ? undefined : "not found");
        return;
      }
      const body = await readFile(join(site, "index.html"));
      res
        .writeHead(200, {
          ...securityHeaders,
          "Content-Type": "text/html; charset=utf-8",
          Refresh: String(refreshSeconds),
        })
        .end(head ? undefined : body);
    } catch {
      res
        .writeHead(503, {
          ...securityHeaders,
          "Content-Type": "text/plain; charset=utf-8",
          Refresh: "10",
        })
        .end(head ? undefined : "not rendered yet");
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const site = process.env.SITE;
  if (!site) throw new Error("SITE is required");
  const port = Number(process.env.PORT ?? 8090);
  const host = process.env.HOST ?? "0.0.0.0";
  createSiteServer({ site, refreshSeconds: Number(process.env.REFRESH ?? 30) }).listen(
    port,
    host,
    () => console.log(`dashboard on http://${host}:${port}/ from ${site}`),
  );
}
