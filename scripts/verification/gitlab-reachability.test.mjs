import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { isGitLabUnreachable } from "./gitlab-reachability.mjs";

test("a refused connection and a timeout are unreachable", async () => {
  // A port with nothing listening: fetch rejects with TypeError (ECONNREFUSED).
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const refused = await fetch(`http://127.0.0.1:${port}/`).catch((error) => error);
  assert.equal(isGitLabUnreachable(refused), true);
  const timedOut = await fetch("http://10.255.255.1/", { signal: AbortSignal.timeout(50) }).catch(
    (e) => e,
  );
  assert.equal(isGitLabUnreachable(timedOut), true);
});

test("server-side and throttling statuses are unreachable; client errors and others are not", () => {
  for (const status of [500, 502, 503, 504, 429])
    assert.equal(isGitLabUnreachable({ status }), true, String(status));
  for (const status of [400, 401, 403, 404, 409])
    assert.equal(isGitLabUnreachable({ status }), false, String(status));
  for (const error of [
    new Error("Unexpected repository URL"),
    new SyntaxError("bad json"),
    undefined,
    "x",
  ])
    assert.equal(isGitLabUnreachable(error), false, String(error));
});
