import assert from "node:assert/strict";
import { test } from "node:test";

import { render } from "./axiom-status.mjs";

const healthy = {
  at: "2026-12-22T00:00:00.000Z",
  bootId: "b",
  git: { branch: "main", head: "abc1234", dirty: [] },
  services: { "axiom-watcher": "active", "axiom-symphonies": "active" },
  symphony: { counts: { running: 0 }, running: [] },
  boundaryGate: { ok: true, detail: "matches" },
  journalInvariants: { ok: true, detail: "hold" },
  metrics: {
    managedTasks: 2,
    mergedTasks: 1,
    autonomousCompletionRate: 0.5,
    recoveredAfterFailedVerification: 0,
    tasksWithFailedVerification: 0,
    humanInterventions: 0,
  },
};

test("a healthy state reports no problems", () => {
  assert.match(render(healthy), /問題: なし$/);
});

test("every failing check is listed as a problem", () => {
  const out = render({
    ...healthy,
    git: { ...healthy.git, dirty: [" M x"] },
    services: { "axiom-watcher": "inactive", "axiom-symphonies": "active" },
    symphony: "unreachable",
    boundaryGate: { ok: false, detail: "stale" },
    journalInvariants: { ok: false, detail: "broken" },
    metrics: { error: "no db" },
  });
  for (const expected of [
    "axiom-watcher が inactive",
    "境界ゲート",
    "journal 不変条件が成立しない",
    "状態 API",
    "未コミットの変更 1 件",
    "指標 取得失敗",
  ])
    assert.ok(out.includes(expected), expected);
});
