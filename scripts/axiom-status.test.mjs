import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  collectUnits,
  healthUnits,
  parseUnitShow,
  problems,
  recordRestartBaseline,
  render,
} from "./axiom-status.mjs";

const unit = (over = {}) => ({
  load: "loaded",
  active: "active",
  sub: "running",
  result: "success",
  nRestarts: 0,
  previousNRestarts: 0,
  ...over,
});
const healthyUnits = Object.fromEntries(healthUnits.map((id) => [id, unit()]));
const withUnit = (id, over) => ({ units: { ...healthyUnits, [id]: unit(over) } });

const healthy = {
  at: "2026-12-22T00:00:00.000Z",
  bootId: "b",
  git: { branch: "main", head: "abc1234", dirty: [] },
  services: { "axiom-watcher": "active", "axiom-symphonies": "active" },
  units: healthyUnits,
  symphony: {
    "axiom-lab": { counts: { running: 0, retrying: 0, blocked: 0 }, running: [] },
    "axiom-self": { counts: { running: 0, retrying: 0, blocked: 0 }, running: [] },
  },
  boundaryGate: { ok: true, detail: "matches" },
  journalInvariants: { ok: true, detail: "hold" },
  dashboard: {
    page: { ok: true, renderedAt: "2026-12-21T23:59:30.000Z" },
    render: "success",
    head: "87a2933c3b4b",
  },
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
    [
      { dashboard: { ...healthy.dashboard, page: "unreachable" } },
      "ダッシュボード（8090）に到達できない",
    ],
    [
      {
        dashboard: {
          ...healthy.dashboard,
          page: { ok: false, renderedAt: "2026-12-21T23:00:00.000Z" },
        },
      },
      "ダッシュボードのページが 5 分以上更新されていない（最終 2026-12-21T23:00:00.000Z）",
    ],
    [
      { dashboard: { ...healthy.dashboard, render: "exit-code" } },
      "ダッシュボードの描画が失敗している（Result=exit-code、前のページを配信中）",
    ],
    // H2 restart limits: a manual (re)start after the limit is refused with Result=start-limit-hit.
    [
      withUnit("axiom-watcher.service", {
        active: "failed",
        sub: "failed",
        result: "start-limit-hit",
        nRestarts: 2,
        previousNRestarts: 2,
      }),
      "axiom-watcher.service が起動回数制限で停止している（Result=start-limit-hit、NRestarts=2）。復旧: systemctl --user reset-failed axiom-watcher.service && systemctl --user start axiom-watcher.service",
    ],
    // When the limit trips inside the automatic restart loop, systemd 252 keeps the last exit result
    // (measured with a transient unit: Result=exit-code, not start-limit-hit), so `failed` alone counts.
    [
      withUnit("axiom-dashboard-vm.service", {
        active: "failed",
        sub: "failed",
        result: "exit-code",
        nRestarts: 5,
        previousNRestarts: 5,
      }),
      "axiom-dashboard-vm.service が failed（Result=exit-code、NRestarts=5、起動回数制限の可能性あり）。復旧: systemctl --user reset-failed axiom-dashboard-vm.service && systemctl --user start axiom-dashboard-vm.service",
    ],
    [
      withUnit("axiom-symphonies.service", { nRestarts: 3, previousNRestarts: 1 }),
      "axiom-symphonies.service の自動再起動が前回の確認から増えた（NRestarts 1 → 3）",
    ],
    // `systemctl show` prints Result=success for a unit that does not exist: LoadState decides.
    [
      withUnit("axiom-gitlab.service", { load: "not-found", active: "inactive", sub: "dead" }),
      "axiom-gitlab.service が読み込まれていない（LoadState=not-found）",
    ],
    [
      { units: { error: "Failed to connect to bus" } },
      "ユニット状態（systemctl show）を取得できない",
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

test("the dashboard line shows the page freshness, the last render result and the served dashboard version", () => {
  const lines = render(healthy).split("\n");
  assert.ok(
    lines.includes(
      "ダッシュボード ok: 描画 2026-12-21T23:59:30.000Z / 直近の描画 success / 版 87a2933c3b4b",
    ),
    lines.join("\n"),
  );
  const down = render({
    ...healthy,
    dashboard: { page: "unreachable", render: "success", head: null },
  }).split("\n");
  assert.ok(
    down.includes("ダッシュボード NG: 到達できない / 直近の描画 success / 版 —"),
    down.join("\n"),
  );
});

// collect() is async: a caller that forgets to await it reads fields of a Promise (the dashboard
// snapshot did so after collect became async and failed on every run until it was noticed).
test("every script that calls collect() from axiom-status awaits it", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = new URL("..", import.meta.url).pathname;
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.name.endsWith(".mjs") && !entry.name.endsWith(".test.mjs"))
        files.push(join(dir, entry.name));
    }
  };
  walk(join(root, "scripts"));
  const unawaited = files.filter((file) => {
    const source = readFileSync(file, "utf8");
    return (
      /axiom-status\.mjs/.test(source) &&
      /(?<!await\s+)\bcollect\(\)/.test(source.replace(/export async function collect\(\)/, ""))
    );
  });
  assert.deepEqual(unawaited, []);
});

// Real `systemctl --user show A B C D -p Id,LoadState,ActiveState,SubState,Result,NRestarts,ActiveEnterTimestamp`
// output: one block per unit in argument order, properties in systemd's own order, blank line between blocks.
const showOutput = [
  "Result=success\nNRestarts=0\nId=axiom-watcher.service\nLoadState=loaded\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Fri 2026-12-25 15:08:22 JST",
  "Result=exit-code\nNRestarts=5\nId=axiom-symphonies.service\nLoadState=loaded\nActiveState=failed\nSubState=failed\nActiveEnterTimestamp=Thu 2026-12-24 22:54:17 JST",
  "Result=success\nNRestarts=1\nId=axiom-dashboard-vm.service\nLoadState=loaded\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Wed 2026-12-23 14:55:28 JST",
  "Result=success\nNRestarts=0\nId=axiom-gitlab.service\nLoadState=not-found\nActiveState=inactive\nSubState=dead\nActiveEnterTimestamp=",
].join("\n\n");

test("parseUnitShow reads one record per block regardless of property order", () => {
  assert.deepEqual(parseUnitShow(showOutput), [
    {
      id: "axiom-watcher.service",
      load: "loaded",
      active: "active",
      sub: "running",
      result: "success",
      nRestarts: 0,
      activeEnter: "Fri 2026-12-25 15:08:22 JST",
    },
    {
      id: "axiom-symphonies.service",
      load: "loaded",
      active: "failed",
      sub: "failed",
      result: "exit-code",
      nRestarts: 5,
      activeEnter: "Thu 2026-12-24 22:54:17 JST",
    },
    {
      id: "axiom-dashboard-vm.service",
      load: "loaded",
      active: "active",
      sub: "running",
      result: "success",
      nRestarts: 1,
      activeEnter: "Wed 2026-12-23 14:55:28 JST",
    },
    {
      id: "axiom-gitlab.service",
      load: "not-found",
      active: "inactive",
      sub: "dead",
      result: "success",
      nRestarts: 0,
      activeEnter: null,
    },
  ]);
  assert.equal(parseUnitShow("Id=x.service\nNRestarts=[not set]")[0].nRestarts, null);
});

test("collectUnits queries the four H2 units and pairs NRestarts with the recorded baseline", () => {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    return { ok: true, out: showOutput };
  };
  // The first baseline format (bare NRestarts numbers) is still read.
  const baseline = { "axiom-watcher.service": 0, "axiom-symphonies.service": 2 };
  const { units } = collectUnits({ exec, readBaseline: () => baseline });
  assert.deepEqual(calls, [
    [
      "systemctl",
      "--user",
      "show",
      ...healthUnits,
      "-p",
      "Id,LoadState,ActiveState,SubState,Result,NRestarts,ActiveEnterTimestamp",
    ],
  ]);
  assert.deepEqual(Object.keys(units), healthUnits);
  assert.equal(units["axiom-symphonies.service"].previousNRestarts, 2);
  assert.equal(units["axiom-dashboard-vm.service"].previousNRestarts, null);
  assert.deepEqual(problems({ ...healthy, units }), [
    "axiom-symphonies.service が failed（Result=exit-code、NRestarts=5、起動回数制限の可能性あり）。復旧: systemctl --user reset-failed axiom-symphonies.service && systemctl --user start axiom-symphonies.service",
    "axiom-symphonies.service の自動再起動が前回の確認から増えた（NRestarts 2 → 5）",
    "axiom-gitlab.service が読み込まれていない（LoadState=not-found）",
  ]);
});

test("collectUnits reports a failed systemctl call and a unit missing from the output", () => {
  assert.deepEqual(
    collectUnits({ exec: () => ({ ok: false, out: "bus" }), readBaseline: () => ({}) }),
    {
      error: "bus",
    },
  );
  const { units } = collectUnits({
    exec: () => ({ ok: true, out: showOutput.split("\n\n")[0] }),
    readBaseline: () => ({}),
  });
  assert.equal(units["axiom-gitlab.service"].load, "missing");
  assert.ok(
    problems({ ...healthy, units }).includes(
      "axiom-gitlab.service が読み込まれていない（LoadState=missing）",
    ),
  );
});

test("no restart problem without a baseline, after a reset with no restarts since, or when nothing changed", () => {
  for (const over of [
    { nRestarts: 4, previousNRestarts: null },
    { nRestarts: 0, previousNRestarts: 3 },
    { nRestarts: 2, previousNRestarts: 2 },
    { nRestarts: 2, previousNRestarts: 2, activeEnter: "B", previousActiveEnter: "B" },
    { nRestarts: 2, previousNRestarts: 2, activeEnter: "B", previousActiveEnter: null },
    { nRestarts: 0, previousNRestarts: 0, activeEnter: "B", previousActiveEnter: "A" },
    { nRestarts: null, previousNRestarts: 2 },
  ])
    assert.deepEqual(
      problems({ ...healthy, ...withUnit("axiom-watcher.service", over) }),
      [],
      JSON.stringify(over),
    );
});

// A manual restart or reset-failed zeroes NRestarts (measured on systemd 252), so restarts after a reset
// can leave the counter below, or equal to, the previous value: both are still restarts.
test("automatic restarts after a counter reset are reported", () => {
  const cases = [
    [{ nRestarts: 1, previousNRestarts: 3 }, "前回 3 → 今回 1"],
    [
      { nRestarts: 2, previousNRestarts: 2, activeEnter: "B", previousActiveEnter: "A" },
      "前回 2 → 今回 2",
    ],
  ];
  for (const [over, counts] of cases)
    assert.deepEqual(
      problems({ ...healthy, ...withUnit("axiom-watcher.service", over) }),
      [
        `axiom-watcher.service はカウンタのリセット（手動再起動または reset-failed）の後に自動再起動している（NRestarts ${counts}）`,
      ],
      JSON.stringify(over),
    );
});

test("a failed unit is reported once even though the service list also shows it", () => {
  const s = {
    ...healthy,
    services: { ...healthy.services, "axiom-watcher": "failed" },
    ...withUnit("axiom-watcher.service", {
      active: "failed",
      sub: "failed",
      result: "exit-code",
      nRestarts: 5,
      previousNRestarts: 5,
    }),
  };
  assert.deepEqual(problems(s), [
    "axiom-watcher.service が failed（Result=exit-code、NRestarts=5、起動回数制限の可能性あり）。復旧: systemctl --user reset-failed axiom-watcher.service && systemctl --user start axiom-watcher.service",
  ]);
  // A unit that is merely stopped stays a service problem.
  const stopped = { ...healthy, services: { ...healthy.services, "axiom-watcher": "inactive" } };
  assert.deepEqual(problems(stopped), ["axiom-watcher が inactive"]);
});

test("the unit line shows state, result and NRestarts of every H2 unit", () => {
  const lines = render({
    ...healthy,
    ...withUnit("axiom-symphonies.service", { nRestarts: 3, previousNRestarts: 1 }),
  }).split("\n");
  assert.ok(
    lines.includes(
      "ユニット axiom-watcher.service=active/success 再起動0 axiom-symphonies.service=active/success 再起動3（前回1） axiom-dashboard-vm.service=active/success 再起動0 axiom-gitlab.service=active/success 再起動0",
    ),
    lines.join("\n"),
  );
  assert.ok(
    render({ ...healthy, units: { error: "bus" } })
      .split("\n")
      .includes("ユニット 取得失敗: bus"),
  );
});

test("recordRestartBaseline writes the counters that the next collectUnits compares against", () => {
  const dir = mkdtempSync(join(tmpdir(), "axiom-status-baseline-"));
  try {
    const file = join(dir, "state", "unit-restarts.json");
    const units = {
      ...healthyUnits,
      "axiom-watcher.service": unit({ activeEnter: "Fri 2026-12-25 15:08:22 JST" }),
      "axiom-symphonies.service": unit({ nRestarts: 3 }),
      "axiom-gitlab.service": unit({ nRestarts: null }),
    };
    recordRestartBaseline(units, file);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(saved, {
      "axiom-watcher.service": { nRestarts: 0, activeEnter: "Fri 2026-12-25 15:08:22 JST" },
      "axiom-symphonies.service": { nRestarts: 3, activeEnter: null },
      "axiom-dashboard-vm.service": { nRestarts: 0, activeEnter: null },
    });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const { units: next } = collectUnits({
      exec: () => ({ ok: true, out: showOutput }),
      baselineFile: file,
    });
    assert.equal(next["axiom-symphonies.service"].previousNRestarts, 3);
    assert.equal(next["axiom-watcher.service"].previousActiveEnter, "Fri 2026-12-25 15:08:22 JST");
    assert.equal(next["axiom-symphonies.service"].previousActiveEnter, null);
    // An unreadable baseline means "no baseline", never a crash.
    writeFileSync(file, "{not json");
    const { units: none } = collectUnits({
      exec: () => ({ ok: true, out: showOutput }),
      baselineFile: file,
    });
    assert.equal(none["axiom-symphonies.service"].previousNRestarts, null);
    // A failed systemctl call records nothing.
    recordRestartBaseline({ error: "bus" }, file);
    assert.equal(readFileSync(file, "utf8"), "{not json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// collect() also runs every 30 s inside the dashboard render: only the CLI may advance the baseline,
// otherwise the render would consume each rise before a session sees it.
test("only the CLI entry point records the restart baseline", () => {
  const source = readFileSync(new URL("./axiom-status.mjs", import.meta.url), "utf8");
  const entry = source.slice(source.indexOf("if (import.meta.url ==="));
  const body = source.slice(0, source.indexOf("if (import.meta.url ==="));
  assert.match(entry, /recordRestartBaseline\(/);
  assert.equal(
    body.match(/recordRestartBaseline\(/g)?.length,
    1,
    "only its definition outside the entry point",
  );
});
