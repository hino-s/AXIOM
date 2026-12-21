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
});
