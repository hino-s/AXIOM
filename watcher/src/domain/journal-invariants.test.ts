import assert from "node:assert/strict";
import { test } from "node:test";

import { checkTaskInvariants } from "./journal-invariants.ts";
import type { TaskEvent } from "./task.ts";

const taskId = "lab:AXL-1";
const binding = {
  instance: "http://127.0.0.1:8929",
  projectId: 1,
  mrIid: 4,
  target: "main",
  policyVersion: "axl-1-demo-v1",
  taskId,
};
const [h1, h2, base] = ["1", "2", "b"].map((c) => c.repeat(40)) as [string, string, string];
let id = 0;
const ev = (type: string, body: unknown): TaskEvent => ({
  id: ++id,
  taskId,
  type,
  body: typeof body === "string" ? body : JSON.stringify(body),
  createdAt: new Date(Date.UTC(2026, 11, 21, 10, id)).toISOString(),
});
const verdict = (attempt: number, head: string, verification: "passed" | "failed") =>
  ev("gitlab_verification", {
    ...binding,
    head,
    base,
    verificationId: `verify-4-${attempt}`,
    generation: 1,
    attempt,
    verification,
    ...(verification === "failed"
      ? { failure: { expected: "e", observed: "o", reproduce: "r" } }
      : {}),
  });
const intent = (head: string) =>
  ev("gitlab_merge_intent", {
    ...binding,
    head,
    base,
    verificationId: "verify-4-2",
    generation: 1,
    attempt: 2,
    verification: "passed",
    intentId: "intent-4-2",
  });
const merged = (intentEventId: number, head: string) =>
  ev("gitlab_merge_observed", {
    intentEventId,
    attempt: 1,
    state: "confirmed",
    mergedHead: head,
    targetHead: head,
    reference: "fast-forward-diff",
  });

test("a failed first candidate, a retry and one verified merge satisfy every invariant", () => {
  id = 0;
  const events = [
    ev("gitlab_launch_reserved", "[1,1]"),
    verdict(1, h1, "failed"),
    ev("gitlab_launch_reserved", "[1,2]"),
    verdict(2, h2, "passed"),
  ];
  const i = intent(h2);
  assert.deepEqual(checkTaskInvariants([...events, i, merged(i.id, h2)]), []);
});

test("merging a head other than the verified one is a violation", () => {
  id = 0;
  const v = verdict(1, h1, "failed");
  const i = intent(h1);
  const found = checkTaskInvariants([v, i, merged(i.id, h1)]).map((x) => x.invariant);
  assert.deepEqual(found, ["intent-head-verified", "merged-head-verified"]);
});

test("two confirmed merges and two verdicts for one head are violations", () => {
  id = 0;
  const v1 = verdict(1, h2, "passed");
  const v2 = verdict(2, h2, "passed");
  const i = intent(h2);
  const found = checkTaskInvariants([v1, v2, i, merged(i.id, h2), merged(i.id, h2)]).map(
    (x) => x.invariant,
  );
  assert.deepEqual(found.sort(), ["one-verdict-per-head", "single-merge"]);
});

test("a launch slot reserved twice is a violation unless a recovery was recorded in between", () => {
  id = 0;
  const twice = [ev("gitlab_launch_reserved", "[1,1]"), ev("gitlab_launch_reserved", "[1,1]")];
  assert.deepEqual(
    checkTaskInvariants(twice).map((x) => x.invariant),
    ["launch-slot-unique"],
  );
  id = 0;
  const recovered = [
    ev("gitlab_launch_reserved", "[1,1]"),
    ev("gitlab_launch_recovered", { slot: [1, 1], holder: { proof: "rebooted", bootId: "b" } }),
    ev("gitlab_launch_reserved", "[1,1]"),
  ];
  assert.deepEqual(checkTaskInvariants(recovered), []);
  // Counting alone would accept this: the second reservation happened while the slot was held.
  id = 0;
  const late = [
    ev("gitlab_launch_reserved", "[1,1]"),
    ev("gitlab_launch_reserved", "[1,1]"),
    ev("gitlab_launch_recovered", { slot: [1, 1], holder: { proof: "rebooted", bootId: "b" } }),
  ];
  assert.deepEqual(
    checkTaskInvariants(late).map((x) => [x.invariant, x.eventIds]),
    [["launch-slot-unique", [2]]],
  );
  id = 0;
  assert.deepEqual(
    checkTaskInvariants([ev("gitlab_launch_recovered", { slot: [1, 1] })]).map((x) => x.invariant),
    ["launch-slot-unique"],
  );
});

test("an intent before its verdict, or bound to another verification or MR, is a violation", () => {
  id = 0;
  const early = intent(h2);
  const v = verdict(2, h2, "passed");
  assert.deepEqual(
    checkTaskInvariants([early, v]).map((x) => x.invariant),
    ["intent-head-verified"],
  );
  id = 0;
  const v2 = verdict(2, h2, "passed");
  const otherGeneration = ev("gitlab_merge_intent", {
    ...JSON.parse(intent(h2).body!),
    generation: 2,
  });
  const otherMr = ev("gitlab_merge_intent", { ...JSON.parse(intent(h2).body!), mrIid: 9 });
  const found = checkTaskInvariants([v2, otherGeneration, otherMr])
    .filter((x) => x.invariant === "intent-head-verified")
    .map((x) => x.eventIds[0]);
  assert.deepEqual(found, [otherGeneration.id, otherMr.id]);
});

test("a confirmed merge must name an earlier intent of this task and merge exactly its head", () => {
  id = 0;
  const v = verdict(2, h2, "passed");
  const i = intent(h2);
  const unknownIntent = merged(999, h2);
  const otherHead = merged(i.id, h1);
  const found = checkTaskInvariants([v, i, unknownIntent, otherHead])
    .filter((x) => x.invariant === "merged-head-verified")
    .map((x) => x.eventIds[0]);
  assert.deepEqual(found, [unknownIntent.id, otherHead.id]);
});

test("re-verifying the same head in a new generation is not a duplicate verdict", () => {
  id = 0;
  const g1 = verdict(1, h1, "failed");
  const g2 = ev("gitlab_verification", {
    ...JSON.parse(g1.body!),
    generation: 2,
    verificationId: "verify-4-3",
  });
  assert.deepEqual(checkTaskInvariants([g1, g2]), []);
});

test("integration_health rows neither hide nor add invariant violations", () => {
  id = 0;
  const health = (state: "down" | "up") =>
    ev("integration_health", {
      name: "GitLab",
      state,
      since: "2026-12-21T10:00:00.000Z",
      at: "2026-12-21T10:00:00.000Z",
      failures: 3,
    });
  const v = verdict(2, h1, "passed");
  const i = intent(h1);
  const clean = [health("down"), v, health("up"), i, merged(i.id, h1)];
  assert.deepEqual(checkTaskInvariants(clean), []);
  const twice = [...clean, health("down"), merged(i.id, h1)];
  assert.deepEqual(
    checkTaskInvariants(twice).map((x) => x.invariant),
    checkTaskInvariants(twice.filter((e) => e.type !== "integration_health")).map(
      (x) => x.invariant,
    ),
  );
  assert.deepEqual(
    checkTaskInvariants(twice).map((x) => x.invariant),
    ["single-merge"],
  );
});
