import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildSelfPolicy,
  changeableAreas,
  protectedImportClosure,
  protectedPaths,
  refusal,
} from "./axiom-self-policy.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const tracked = execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const read = (file) => readFileSync(join(root, file), "utf8");
const closure = protectedImportClosure(tracked, read);
const image = "localhost/axiom-verify-deps@sha256:" + "a".repeat(64);
const build = (paths, extra = {}) =>
  buildSelfPolicy({
    id: "axl-self-v1",
    tracked,
    read,
    paths,
    acceptance: "AXL-1.acceptance.test.ts",
    acceptanceCount: 3,
    image,
    candidateTests: paths.filter((p) => p.endsWith(".test.ts")),
    policyDirectory: "/trusted/policies",
    ...extra,
  });

test("a Slack view change gets a policy that preserves every other tracked file", () => {
  const paths = ["watcher/src/slack/views.ts", "watcher/src/slack/views.test.ts"];
  const policy = build(paths);
  assert.deepEqual(policy.paths, paths);
  assert.equal(policy.paths.length + policy.preservedPaths.length, tracked.length);
  assert.ok(policy.preservedPaths.includes("scripts/verification/run-node-policy.mjs"));
  assert.ok(policy.preservedPaths.includes("run.sh"));
});

test("the verification mechanism, safety alerts, dependencies and trust documents are never changeable", () => {
  const refusedExamples = [
    "scripts/verification/run-node-policy.mjs",
    "scripts/gitlab-trust-boundary/gate.mjs",
    "scripts/codex-workflow-gate.mjs",
    "scripts/gitlab-verification-job.mjs",
    "scripts/codex-boundary/gate.mjs",
    "scripts/policies/codex-workflow-v1.json",
    "watcher/src/watcher/launch-slot.ts",
    "watcher/src/watcher/gitlab-reconciliation.ts",
    "watcher/src/watcher/ops-alert-delivery.ts",
    "watcher/src/domain/ops-alerts.ts",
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
  for (const path of refusedExamples) assert.ok(refusal(path, closure), path);
  for (const path of ["watcher/src/watcher/launch-slot.ts", "package.json", "docs/trust-model.md"])
    assert.throws(() => build([path]), /refused/, path);
});

// Review of 4e428c9: protected verification dispatch and the Linear mirror import the Linear
// client, and protected config imports a Slack module; changing those changes protected behaviour.
test("modules imported (transitively) by protected code are refused", () => {
  for (const path of [
    "watcher/src/integrations/linear/client.ts",
    "watcher/src/integrations/linear/queries.ts",
    "watcher/src/integrations/linear/workpad.ts",
    "watcher/src/slack/assignee.ts",
  ]) {
    assert.equal(refusal(path, closure), "imported by protected code", path);
    assert.throws(
      () => build([path, "watcher/src/slack/views.test.ts"]),
      /imported by protected code/,
    );
  }
  // No changeable file is reachable from protected (non-composition-root) code.
  for (const path of tracked.filter((p) => !refusal(p, closure)))
    assert.ok(!closure.has(path), path);
});

// A relative import the closure cannot resolve (extensionless "./x", ".js" naming a .ts file)
// would silently escape it; fail here so the resolver is extended before such imports appear.
test("every relative import in protected code resolves to a tracked file (or the known untracked user config)", () => {
  const known = new Set([
    "config/src/root-config.ts -> ../../config.ts",
    // Source text of a generated probe written into a sandbox, not an import of this module.
    "scripts/codex-workflow-verification.mjs -> ./${source}",
    // Source text of the trusted render entry written next to candidate files in the sandbox.
    "scripts/dashboard/render-vm.mjs -> ./dashboard/v2/snapshot.ts",
    "scripts/dashboard/render-vm.mjs -> ./dashboard/v2/page.ts",
  ]);
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;
  const unresolved = [];
  // Test files are skipped: their fixtures contain import text for synthetic trees.
  const protectedModules = tracked.filter(
    (p) =>
      /\.(?:m?[jt]s)$/.test(p) &&
      !/\.test\.(?:m?[jt]s)$/.test(p) &&
      refusal(p, closure)?.startsWith("protected"),
  );
  for (const file of protectedModules) {
    for (const [, spec] of read(file).matchAll(pattern)) {
      const target = join(dirname(file), spec);
      if (!tracked.includes(target) && !known.has(`${file} -> ${spec}`))
        unresolved.push(`${file} -> ${spec}`);
    }
  }
  assert.deepEqual(unresolved, []);
});

test("the import closure is transitive and follows static and dynamic relative imports", () => {
  const files = {
    "scripts/verification/v.mjs": 'import { a } from "../../lib/a.mjs";\n',
    "lib/a.mjs": 'export const a = await import("./b.mjs");\n',
    "lib/b.mjs": 'import "./c.mjs";\n',
    "lib/c.mjs": "",
    "lib/free.mjs": "",
    "watcher/src/entrypoints/w.ts": 'import "../../../lib/free.mjs";\n',
  };
  const reached = protectedImportClosure(Object.keys(files), (f) => files[f]);
  assert.deepEqual([...reached].sort(), ["lib/a.mjs", "lib/b.mjs", "lib/c.mjs"]);
});

test("paths outside the changeable areas and untracked paths are refused", () => {
  assert.match(refusal("watcher/src/watcher/polling-loop.ts", closure), /outside/);
  assert.match(refusal("scripts/metrics/journal-metrics.mjs", closure), /protected/);
  assert.match(refusal("docs/metrics/human-interventions.jsonl", closure), /protected/);
  assert.match(refusal("docs/state.md", closure), /protected/);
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
});

test("every preserved Watcher test file runs as a protected regression test", () => {
  const paths = ["watcher/src/slack/views.ts", "watcher/src/slack/views.test.ts"];
  const { runner, preservedPaths } = build(paths);
  const watcherTests = tracked.filter((p) => p.startsWith("watcher/") && p.endsWith(".test.ts"));
  assert.ok(watcherTests.length > 40);
  assert.deepEqual(runner.regressionTests, watcherTests.filter((p) => !paths.includes(p)).sort());
  assert.ok(runner.regressionTests.includes("watcher/src/slack/status-timeline.test.ts"));
  assert.ok(!runner.regressionTests.includes("watcher/src/slack/views.test.ts"));
  assert.ok(runner.regressionTests.every((p) => preservedPaths.includes(p)));
});

test("the expected regression names are carried into the policy, and bad ones are refused", () => {
  const paths = ["watcher/src/slack/views.ts", "watcher/src/slack/views.test.ts"];
  assert.deepEqual(build(paths, { regressionNames: ["z", "a"] }).runner.regressionNames, [
    "a",
    "z",
  ]);
  assert.equal(build(paths).runner.regressionNames, undefined);
  assert.throws(() => build(paths, { regressionNames: [] }), /regressionNames/);
});

test("the commit the regression names were measured on is recorded with them", () => {
  const paths = ["watcher/src/slack/views.ts", "watcher/src/slack/views.test.ts"];
  const commit = "3".repeat(40);
  const { runner } = build(paths, { regressionNames: ["a"], regressionNamesBase: commit });
  assert.equal(runner.regressionNamesBase, commit);
  assert.equal(build(paths, { regressionNames: ["a"] }).runner.regressionNamesBase, undefined);
  assert.throws(() => build(paths, { regressionNamesBase: commit }), /regressionNamesBase/);
  assert.throws(
    () => build(paths, { regressionNames: ["a"], regressionNamesBase: "3ed3485" }),
    /regressionNamesBase/,
  );
});

test("self-improvement policies check the formatting of the changeable files", () => {
  const paths = ["watcher/src/slack/views.ts", "watcher/src/slack/views.test.ts"];
  const policy = build(paths);
  assert.equal(policy.runner.formatCheck, true);
  assert.ok(policy.preservedPaths.includes(".oxfmtrc.json"));
});
