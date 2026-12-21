import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchIssueState, headHasVerdict, isHandedOff } from "./handoff.mjs";

const reply =
  (body, ok = true) =>
  async () => ({ ok, json: async () => body });
const issue = (identifier, name) => ({ data: { issue: { identifier, state: { name } } } });

test("only the configured verification status counts as a hand-off", () => {
  assert.equal(isHandedOff("In Review", "In Review"), true);
  assert.equal(isHandedOff(" in review ", "In Review"), true);
  for (const state of ["Todo", "In Progress", "Rework", "Canceled", undefined])
    assert.equal(isHandedOff(state, "In Review"), false, String(state));
  assert.equal(isHandedOff("In Review", undefined), false, "unconfigured status fails closed");
  assert.equal(isHandedOff("In Review", " "), false);
});

test("the ticket state is read from Linear and unobservable states fail closed", async () => {
  const apiKey = "lin_api_test";
  assert.equal(
    await fetchIssueState("AXL-2", { apiKey, request: reply(issue("AXL-2", "In Review")) }),
    "In Review",
  );
  assert.equal(
    await fetchIssueState("AXL-2", { apiKey, request: reply(issue("AXL-9", "In Review")) }),
    undefined,
    "another ticket's state is not this ticket's hand-off",
  );
  assert.equal(
    await fetchIssueState("AXL-2", { request: reply(issue("AXL-2", "In Review")) }),
    undefined,
  );
  assert.equal(
    await fetchIssueState("AXL-2", { apiKey, request: reply({}, false), attempts: 2 }),
    undefined,
  );
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) throw new Error("network");
    return { ok: true, json: async () => issue("AXL-2", "In Review") };
  };
  assert.equal(await fetchIssueState("AXL-2", { apiKey, request: flaky }), "In Review");
  assert.equal(calls, 3);
});

// Regression for 07B: after a (false) failed verdict, resubmitting the same tree in Rework was
// reported "unchanged" and left no new head to verify. The hook now asks whether the branch head
// already has a verdict.
test("a head with a recorded verdict is recognised from the Watcher journal", async (context) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createDatabase } = await import("../../watcher/src/persistence/database.ts");
  const { WatcherStore } = await import("../../watcher/src/persistence/store.ts");
  const { linearTeams } = await import("../../watcher/src/watcher/runner.test-support.ts");
  const root = mkdtempSync(join(tmpdir(), "axiom-handoff-verdict-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "watcher.db");
  const database = createDatabase(path);
  const store = new WatcherStore(database.db);
  store.syncDefinitions(
    [{ name: "service-a", url: "https://watcher.test/state", linearTeam: "workspace-a-eng" }],
    linearTeams(),
  );
  store.replaceSnapshots({
    "service-a": {
      running: [{ issue_identifier: "ENG-1", state: "Rework" }],
      retrying: [],
      blocked: [],
    },
  });
  const binding = {
    kind: "requirement",
    instance: "http://127.0.0.1:8929",
    projectId: 1,
    mrIid: 3,
    target: "main",
    policyVersion: "eng-1-v1",
    taskId: "service-a:ENG-1",
    generation: 1,
  };
  store.recordGitLabRequirement(binding);
  const verified = "b".repeat(40);
  store.recordGitLabReceipt({
    ...binding,
    kind: undefined,
    head: verified,
    base: "a".repeat(40),
    verificationId: "verify-3-1",
    attempt: 1,
    verification: "failed",
    failure: { expected: "e", observed: "o", reproduce: "r" },
  });
  database.close();
  assert.equal(await headHasVerdict(path, verified), true);
  assert.equal(await headHasVerdict(path, "c".repeat(40)), false);
  assert.equal(await headHasVerdict(join(root, "missing.db"), verified), false);
  assert.equal(await headHasVerdict(undefined, verified), false);
});
