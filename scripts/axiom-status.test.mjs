import assert from "node:assert/strict";
import { test } from "node:test";

import { problems, render } from "./axiom-status.mjs";

const healthy = {
  at: "2026-12-22T00:00:00.000Z",
  bootId: "b",
  git: { branch: "main", head: "abc1234", dirty: [] },
  services: { "axiom-watcher": "active", "axiom-symphonies": "active" },
  symphony: {
    "axiom-lab": { counts: { running: 0, retrying: 0, blocked: 0 }, running: [] },
    "axiom-self": { counts: { running: 0, retrying: 0, blocked: 0 }, running: [] },
  },
  boundaryGate: { ok: true, detail: "matches" },
  journalInvariants: { ok: true, detail: "hold" },
  metrics: {
    managedTasks: 2,
    mergedTasks: 1,
    autonomouslyMergedTasks: 1,
    autonomousCompletionRate: 0.5,
    autonomouslyRecoveredAfterFailedVerification: 0,
    tasksWithFailedVerification: 0,
    humanInterventions: 0,
    mergedWithoutMatchingPassedVerdict: [],
  },
};
const problemLine = (s) => render(s).split("\n").at(-1);

test("a healthy state reports no problems", () => {
  assert.deepEqual(problems(healthy), []);
  assert.equal(problemLine(healthy), "問題: なし");
});

test("each failing check appears on the problem line on its own", () => {
  const cases = [
    [{ services: { "axiom-watcher": "inactive" } }, "axiom-watcher が inactive"],
    [{ boundaryGate: { ok: false, detail: "stale" } }, "境界ゲートの記録が現在の入力と一致しない"],
    [{ journalInvariants: { ok: false, detail: "broken" } }, "journal 不変条件が成立しない"],
    [
      { symphony: { ...healthy.symphony, "axiom-self": "unreachable" } },
      "Symphony axiom-self の状態 API に到達できない",
    ],
    [{ symphony: {} }, "有効な Symphony インスタンスが設定にない"],
    [{ git: { ...healthy.git, dirty: [" M x"] } }, "追跡ファイルに未コミットの変更 1 件"],
    [{ metrics: { error: "no db" } }, "指標を算出できない"],
    [
      { metrics: { ...healthy.metrics, mergedWithoutMatchingPassedVerdict: ["axiom-lab:AXL-9"] } },
      "合格判定のない head のマージ: axiom-lab:AXL-9",
    ],
  ];
  for (const [patch, expected] of cases) {
    const s = { ...healthy, ...patch };
    assert.deepEqual(problems(s), [expected]);
    assert.equal(problemLine(s), `問題: ${expected}`);
  }
});

test("every instance gets its own Symphony line", () => {
  const lines = render(healthy).split("\n");
  assert.ok(lines.includes("Symphony axiom-lab running=[] retrying=0 blocked=0"));
  assert.ok(lines.includes("Symphony axiom-self running=[] retrying=0 blocked=0"));
});
