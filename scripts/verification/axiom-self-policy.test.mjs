import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildSelfPolicy, changeableAreas, protectedPaths, refusal } from "./axiom-self-policy.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const tracked = execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const image = "localhost/axiom-verify-deps@sha256:" + "a".repeat(64);
const build = (paths, extra = {}) =>
  buildSelfPolicy({
    id: "axl-self-v1",
    tracked,
    paths,
    acceptance: "AXL-1.acceptance.test.ts",
    acceptanceCount: 3,
    image,
    candidateTests: paths.filter((p) => p.endsWith(".test.ts")),
    policyDirectory: "/trusted/policies",
    ...extra,
  });

test("a notification change gets a policy that preserves every other tracked file", () => {
  const paths = [
    "watcher/src/watcher/ops-alert-delivery.ts",
    "watcher/src/watcher/ops-alert-delivery.test.ts",
  ];
  const policy = build(paths);
  assert.deepEqual(policy.paths, paths);
  assert.equal(policy.paths.length + policy.preservedPaths.length, tracked.length);
  assert.ok(policy.preservedPaths.includes("scripts/verification/run-node-policy.mjs"));
  assert.ok(policy.preservedPaths.includes("run.sh"));
});

test("the verification mechanism, permissions, dependencies and trust documents are never changeable", () => {
  const refusedExamples = [
    "scripts/verification/run-node-policy.mjs",
    "scripts/gitlab-trust-boundary/gate.mjs",
    "scripts/codex-workflow-gate.mjs",
    "scripts/gitlab-verification-job.mjs",
    "scripts/codex-boundary/gate.mjs",
    "scripts/policies/codex-workflow-v1.json",
    "watcher/src/watcher/launch-slot.ts",
    "watcher/src/watcher/gitlab-reconciliation.ts",
    "watcher/src/domain/journal-invariants.ts",
    "watcher/src/persistence/task-event-store.ts",
    "watcher/src/integrations/gitlab/merge-observation.ts",
    "symphonies/axiom-lab/elixir/WORKFLOW.md",
    "package.json",
    "watcher/package.json",
    "watcher/src/slack/package.json",
    "watcher/tsconfig.json",
    "pnpm-lock.yaml",
    ".github/workflows/ci.yml",
    "docs/trust-model.md",
    "docs/mission.md",
    "AGENTS.md",
  ];
  for (const path of refusedExamples) assert.ok(refusal(path), path);
  for (const path of ["watcher/src/watcher/launch-slot.ts", "package.json", "docs/trust-model.md"])
    assert.throws(() => build([path]), /refused/, path);
});

test("paths outside the changeable areas and untracked paths are refused", () => {
  assert.match(refusal("watcher/src/watcher/polling-loop.ts"), /outside/);
  assert.match(refusal("scripts/metrics/journal-metrics.mjs"), /protected/);
  assert.match(refusal("docs/metrics/human-interventions.jsonl"), /protected/);
  assert.match(refusal("docs/state.md"), /protected/);
  assert.throws(() => build(["watcher/src/slack/new-file.ts"]), /not tracked/);
});

test("no protected entry is shadowed by being listed as changeable, and every protected file exists", () => {
  for (const entry of protectedPaths) {
    assert.ok(!changeableAreas.includes(entry), entry);
    const exists = entry.endsWith("/")
      ? tracked.some((p) => p.startsWith(entry))
      : tracked.includes(entry);
    assert.ok(exists, `protected entry does not match a tracked file: ${entry}`);
  }
  // Every tracked file that a self-improvement ticket may change is listed here for review.
  const changeable = tracked.filter((p) => !refusal(p));
  assert.ok(
    changeable.length > 0 && changeable.every((p) => !p.startsWith("scripts/verification/")),
  );
});
