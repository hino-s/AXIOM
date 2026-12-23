import assert from "node:assert/strict";
import { test } from "node:test";

import { confirmedHeadsOf, maxPageBytes, runnerSource, validatePage } from "./render-vm.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const row = (task_id, body) => ({ task_id, body: JSON.stringify(body) });

test("confirmed heads of one service, newest first, unconfirmed and other services ignored", () => {
  const rows = [
    row("axiom-lab:AXL-1", { state: "confirmed", mergedHead: A }),
    row("axiom-self:AXL-2", { state: "confirmed", mergedHead: C }),
    row("axiom-lab:AXL-3", { state: "unconfirmed", mergedHead: C }),
    row("axiom-lab:AXL-4", { state: "confirmed", mergedHead: B }),
    row("axiom-lab:AXL-4", { state: "confirmed", mergedHead: B }),
    row("axiom-lab:AXL-5", { state: "confirmed", mergedHead: "short" }),
    { task_id: "axiom-lab:AXL-6", body: "not json" },
  ];
  assert.deepEqual(confirmedHeadsOf(rows, "axiom-lab"), [B, A]);
  assert.deepEqual(confirmedHeadsOf(rows, "axiom-self"), [C]);
  assert.deepEqual(confirmedHeadsOf(rows, "axiom"), []);
});

test("only a bounded HTML document without script elements is accepted", () => {
  assert.equal(validatePage("<!doctype html><html><body>ok</body></html>"), null);
  assert.equal(validatePage("\n  <!DOCTYPE html><p>ok"), null);
  assert.equal(validatePage(""), "empty output");
  assert.equal(validatePage(undefined), "empty output");
  assert.equal(validatePage("<html>no doctype</html>"), "not an HTML document");
  assert.equal(
    validatePage("<!doctype html><SCRIPT>alert(1)</SCRIPT>"),
    "page contains a script element",
  );
  assert.equal(
    validatePage("<!doctype html><script src=x></script>"),
    "page contains a script element",
  );
  assert.equal(validatePage(`<!doctype html>${"x".repeat(maxPageBytes)}`), "page too large");
});

test("the trusted runner only parses the snapshot and renders the page", () => {
  assert.match(runnerSource, /parseSnapshotV2\(JSON\.parse\(readFileSync\("\.\/snapshot\.json"/);
  assert.match(runnerSource, /from "\.\/dashboard\/v2\/page\.ts"/);
  assert.doesNotMatch(runnerSource, /process\.env|fetch|child_process/);
});
