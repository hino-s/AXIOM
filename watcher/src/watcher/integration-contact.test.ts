import assert from "node:assert/strict";
import { test } from "node:test";

import { isUnavailableResponse, trackContact } from "./integration-contact.ts";

test("a cycle with a failed request is unhealthy even if the cycle itself resolves", async () => {
  const contact = trackContact(async (fail: boolean) => {
    if (fail) throw new Error("ECONNREFUSED");
    return "ok";
  });
  // Model the reconciliation: per-intent failures are caught inside the cycle.
  const cycle = async () => {
    await contact.request(false);
    await contact.request(true).catch(() => undefined);
  };
  await cycle();
  assert.equal(contact.take(), false);
  await contact.request(false);
  assert.equal(contact.take(), true, "counters reset per cycle");
  assert.equal(contact.take(), undefined, "a cycle without requests leaves health unknown");
});

test("5xx and 429 responses count as unavailable; other answers do not", async () => {
  const statuses = [200, 404, 503, 429];
  const contact = trackContact(
    async (status: number) => new Response(null, { status }),
    isUnavailableResponse,
  );
  await contact.request(200);
  await contact.request(404);
  assert.equal(contact.take(), true);
  await contact.request(503);
  assert.equal(contact.take(), false);
  await contact.request(429);
  assert.equal(contact.take(), false);
  assert.equal(statuses.length, 4);
});
