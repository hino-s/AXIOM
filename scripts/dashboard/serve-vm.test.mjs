import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createSiteServer, securityHeaders } from "./serve-vm.mjs";

async function withServer(context, { files = {}, ...options } = {}) {
  const site = mkdtempSync(join(tmpdir(), "axiom-site-"));
  context.after(() => rmSync(site, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(site, name), content);
  const server = createSiteServer({ site, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return { site, request: (path, init) => fetch(base + path, init) };
}

test("serves the rendered page with the security headers and a refresh", async (context) => {
  const { request } = await withServer(context, {
    files: { "index.html": "<!doctype html><p>ok" },
    refreshSeconds: 15,
  });
  const res = await request("/");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<!doctype html><p>ok");
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(res.headers.get("refresh"), "15");
  for (const [name, value] of Object.entries(securityHeaders))
    assert.equal(res.headers.get(name), value, name);
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
  assert.doesNotMatch(res.headers.get("content-security-policy"), /script-src/);
});

test("nothing but / and /healthz is served, not even other files in the site directory", async (context) => {
  const { request } = await withServer(context, {
    files: { "index.html": "x", "snapshot.json": "{}", ".secret": "s" },
  });
  for (const path of [
    "/index.html",
    "/snapshot.json",
    "/.secret",
    "/../index.html",
    "/%2e%2e/etc/passwd",
  ]) {
    const res = await request(path);
    assert.equal(res.status, 404, path);
    assert.equal(await res.text(), "not found");
  }
});

test("only GET and HEAD are answered", async (context) => {
  const { request } = await withServer(context, { files: { "index.html": "x" } });
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await request("/", { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
  }
  const head = await request("/", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("healthz reports when the page was rendered and whether it is fresh", async (context) => {
  const now = Date.parse("2026-12-23T06:00:00Z");
  const { site, request } = await withServer(context, {
    files: { "index.html": "x" },
    now: () => now,
    staleAfterMs: 60_000,
  });
  utimesSync(join(site, "index.html"), new Date(now - 30_000), new Date(now - 30_000));
  assert.deepEqual(await (await request("/healthz")).json(), {
    ok: true,
    renderedAt: "2026-12-23T05:59:30.000Z",
  });
  utimesSync(join(site, "index.html"), new Date(now - 120_000), new Date(now - 120_000));
  assert.equal((await (await request("/healthz")).json()).ok, false);
});

test("a malformed request target gets 400 and the server keeps serving", async (context) => {
  const { connect } = await import("node:net");
  const { request } = await withServer(context, { files: { "index.html": "x" } });
  const port = Number(new URL((await request("/healthz")).url).port);
  for (const target of ["http://[/", "http://a:99999/"]) {
    const reply = await new Promise((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () =>
        socket.end(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`),
      );
      let data = "";
      socket.on("data", (chunk) => (data += chunk));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
      socket.setTimeout(3000, () => reject(new Error("no response")));
    });
    assert.match(reply, /^HTTP\/1\.1 400 /, target);
  }
  assert.equal((await request("/")).status, 200);
});

test("before the first render the server answers 503 without details", async (context) => {
  const { request } = await withServer(context);
  const res = await request("/");
  assert.equal(res.status, 503);
  assert.equal(await res.text(), "not rendered yet");
  assert.equal((await request("/healthz")).status, 503);
});
