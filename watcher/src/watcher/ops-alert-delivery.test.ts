import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { opsAlertEvent, type BoundaryGateState } from "../domain/ops-alerts.ts";
import { createDatabase } from "../persistence/database.ts";
import { WatcherStore } from "../persistence/store.ts";
import type { SlackClient } from "../slack/client-types.ts";
import {
  createOpsAlertDelivery,
  opsAlertOptionsFromEnv,
  readHostBoot,
} from "./ops-alert-delivery.ts";
import { linearTeams } from "./runner.test-support.ts";

const service = "service-a";
const taskId = `${service}:ENG-2`;
const serviceTaskId = `${service}:watcher:${service}`;
const binding = {
  instance: "http://127.0.0.1:8929",
  projectId: 1,
  mrIid: 3,
  target: "main" as const,
  policyVersion: "eng-2-demo-v1",
  taskId,
};
const base = "b".repeat(40);

function failedReceipt(attempt: number, head: string) {
  return {
    ...binding,
    head,
    base,
    verificationId: `verify-3-${attempt}`,
    generation: 1,
    attempt,
    verification: "failed" as const,
    failure: {
      expected: "9/9 pass",
      observed: "Acceptance: 7/9 passed",
      reproduce: "node run.mjs",
    },
  };
}

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "watcher-ops-alerts-"));
  const database = createDatabase(join(directory, "watcher.db"));
  const store = new WatcherStore(database.db);
  context.after(async () => {
    database.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.syncDefinitions(
    [{ name: service, url: "https://watcher.test/state", linearTeam: "workspace-a-eng" }],
    linearTeams(),
  );
  for (const issueIdentifier of ["ENG-2", `watcher:${service}`]) {
    store.upsertTaskFromEventAtomically(
      { type: "updated", service, issueIdentifier, state: "Todo" },
      () => undefined,
    );
  }
  store.setParentMessage(taskId, "C-task", "111.1", "{}");
  store.recordGitLabRequirement({ kind: "requirement", ...binding, generation: 1 });
  const posts: Array<Record<string, unknown>> = [];
  let attempts = 0;
  let failNext = false;
  let slackDown = false;
  let reject = (_message: Record<string, unknown>) => false;
  const slack = {
    chat: {
      postMessage: async (message: Record<string, unknown>) => {
        attempts++;
        if (slackDown || reject(message)) throw new Error("slack down");
        if (failNext) {
          failNext = false;
          throw new Error("slack down");
        }
        posts.push(message);
        return { ok: true, ts: `900.${posts.length}` };
      },
    },
  } as unknown as SlackClient;
  let now = new Date("2026-12-21T09:00:00Z");
  let boot = { bootId: "boot-1", bootStartedAt: "2026-12-21T00:00:00Z" };
  let gate: BoundaryGateState | undefined;
  const reports: string[] = [];
  // A new delivery on the same store is what a Watcher restart looks like to this module.
  const start = () =>
    createOpsAlertDelivery(store, slack, {
      serviceName: service,
      channelId: "C-ops",
      stallAfterMs: 45 * 60_000,
      nonConcludingDispatchLimit: 3,
      integrationFailureThreshold: 3,
      mergeRequestUrl: (iid) => `http://gitlab.test/p/-/merge_requests/${iid}`,
      clock: () => now,
      hostBoot: () => boot,
      boundaryGateState: () => gate,
      report: (message) => reports.push(message),
    });
  const delivery = start();
  return {
    store,
    delivery,
    restart: start,
    posts,
    reports,
    failSlackOnce: () => (failNext = true),
    setSlackDown: (value: boolean) => (slackDown = value),
    /** Rejects the posts the predicate matches, until replaced. */
    setReject: (predicate: (message: Record<string, unknown>) => boolean) => (reject = predicate),
    /** Every postMessage call, accepted or not. */
    attempts: () => attempts,
    setNow: (iso: string) => (now = new Date(iso)),
    setBoot: (value: typeof boot) => (boot = value),
    setGate: (value: BoundaryGateState | undefined) => (gate = value),
  };
}

test("enabling alerts does not replay history; new journal rows are posted once in the task thread", async (t) => {
  const { store, delivery, posts } = await fixture(t);
  store.recordGitLabReceipt(failedReceipt(1, "1".repeat(40)));
  await delivery.cycle();
  assert.equal(posts.length, 0, "a verdict recorded before alerts were enabled is not posted");

  store.recordGitLabReceipt(failedReceipt(2, "2".repeat(40)));
  await delivery.cycle();
  await delivery.cycle();
  const texts = posts.map((p) => String(p.text));
  assert.equal(posts.length, 2, "the new failure and the exhausted budget, each once");
  assert.match(texts[0]!, /ENG-2 検証不合格\*（試行 2）/);
  assert.match(texts[0]!, /<http:\/\/gitlab\.test\/p\/-\/merge_requests\/3\|MR !3>/);
  assert.match(texts[1]!, /自動リトライの上限に達しました/);
  assert.deepEqual(
    posts.map((p) => [p.channel, p.thread_ts, p.reply_broadcast]),
    [
      ["C-task", "111.1", false],
      ["C-task", "111.1", true],
    ],
  );
  assert.equal(store.countEvents(taskId, opsAlertEvent), 2);
});

test("an alert that Slack rejects is not recorded and is retried on the next cycle", async (t) => {
  const { store, delivery, posts, reports, failSlackOnce } = await fixture(t);
  await delivery.cycle();
  store.addEvent({
    taskId,
    type: "gitlab_candidate_rebased",
    actor: "watcher",
    body: JSON.stringify({ slot: [1, 1], exitCode: 5 }),
  });
  failSlackOnce();
  await delivery.cycle();
  assert.equal(posts.length, 0);
  assert.equal(store.countEvents(taskId, opsAlertEvent), 0);
  assert.match(reports[0]!, /candidate-rebase-refused/);
  await delivery.cycle();
  assert.equal(posts.length, 1);
  assert.match(String(posts[0]!.text), /候補の再構成を拒否しました/);
});

test("a stalled task is reported once per stall, with the idle time", async (t) => {
  const { store, delivery, posts, setNow } = await fixture(t);
  await delivery.cycle();
  const reserved = store.addEvent({
    taskId,
    type: "gitlab_launch_reserved",
    actor: "watcher",
    body: "[1,1]",
  });
  setNow(new Date(Date.parse(reserved.createdAt) + 44 * 60_000).toISOString());
  await delivery.cycle();
  assert.equal(posts.length, 0);
  setNow(new Date(Date.parse(reserved.createdAt) + 50 * 60_000).toISOString());
  await delivery.cycle();
  await delivery.cycle();
  assert.equal(posts.length, 1);
  assert.match(String(posts[0]!.text), /ENG-2 が 50 分間進んでいません/);
  assert.equal(posts[0]!.reply_broadcast, true);
});

test("a host restart is reported once per new boot, with the silent window", async (t) => {
  const { store, delivery, posts, setBoot } = await fixture(t);
  await delivery.checkHostBoot();
  assert.equal(posts.length, 0, "the first recorded boot has nothing to compare with");
  const lastWrite = store.getLatestJournalEvent()!.createdAt;
  setBoot({ bootId: "boot-2", bootStartedAt: "2026-12-21T08:06:15Z" });
  await delivery.checkHostBoot();
  await delivery.checkHostBoot();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.channel, "C-ops", "the service task has no card, so the channel is used");
  assert.match(String(posts[0]!.text), /ホストの再起動を検出しました\*（boot boot-2/);
  assert.match(String(posts[0]!.text), new RegExp(`最後の journal 書き込み ${lastWrite}`));
});

test("an integration is reported after consecutive failures and again on recovery", async (t) => {
  const { delivery, posts } = await fixture(t);
  for (let i = 0; i < 4; i++) await delivery.integration("GitLab reconciliation", false);
  assert.equal(posts.length, 1);
  assert.match(String(posts[0]!.text), /GitLab reconciliation への接続に 3 回連続で失敗/);
  await delivery.integration("GitLab reconciliation", true);
  await delivery.integration("GitLab reconciliation", true);
  assert.equal(posts.length, 2);
  assert.match(String(posts[1]!.text), /接続が回復しました/);
});

// Integration alerts are durable: each down/up transition is a journal row (type spelled out here
// so these tests fail on assertions where it is missing), and alerts are derived from those rows
// on every cycle and recorded as ops_alert only after Slack accepts them.
const integrationTexts = (posts: Array<Record<string, unknown>>) =>
  posts.map((p) => String(p.text));

test("an integration-down alert that Slack rejects is posted once on a later cycle", async (t) => {
  const { store, delivery, posts, failSlackOnce } = await fixture(t);
  await delivery.integration("GitLab", false);
  await delivery.integration("GitLab", false);
  failSlackOnce();
  await delivery.integration("GitLab", false);
  assert.equal(posts.length, 0, "Slack rejected the only attempt");
  await delivery.cycle();
  await delivery.cycle();
  await delivery.integration("GitLab", false);
  const texts = integrationTexts(posts);
  assert.equal(texts.length, 1);
  assert.match(texts[0]!, /GitLab への接続に 3 回連続で失敗/);
  assert.equal(store.countEvents(serviceTaskId, opsAlertEvent), 1);
});

test("the recovery of an outage that spans a Watcher restart is reported with its start", async (t) => {
  const { store, delivery, restart, posts, setNow } = await fixture(t);
  for (let i = 0; i < 3; i++) await delivery.integration("GitLab", false);
  assert.equal(posts.length, 1);
  const restarted = restart();
  setNow("2026-12-21T09:30:00Z");
  await restarted.integration("GitLab", false);
  await restarted.integration("GitLab", true);
  await restarted.cycle();
  await restarted.integration("GitLab", true);
  const texts = integrationTexts(posts);
  assert.equal(texts.length, 2);
  assert.match(texts[1]!, /GitLab への接続が回復しました\*（2026-12-21T09:00:00\.000Z から停止）/);
  assert.equal(store.countEvents(serviceTaskId, "integration_health"), 2, "one down, one up");
});

test("an outage that continues across a Watcher restart is not reported down twice", async (t) => {
  const { store, delivery, restart, posts, setNow } = await fixture(t);
  for (let i = 0; i < 3; i++) await delivery.integration("GitLab", false);
  const restarted = restart();
  setNow("2026-12-21T09:10:00Z");
  for (let i = 0; i < 5; i++) await restarted.integration("GitLab", false);
  await restarted.cycle();
  assert.equal(posts.length, 1);
  assert.equal(store.countEvents(serviceTaskId, "integration_health"), 1);
});

test("a down alert and its recovery that both failed to post are posted later, in order", async (t) => {
  const { store, delivery, posts, setSlackDown, setNow } = await fixture(t);
  setSlackDown(true);
  for (let i = 0; i < 3; i++) await delivery.integration("Linear", false);
  setNow("2026-12-21T09:05:00Z");
  await delivery.integration("Linear", true);
  await delivery.cycle();
  assert.equal(posts.length, 0);
  setSlackDown(false);
  await delivery.cycle();
  await delivery.cycle();
  const texts = integrationTexts(posts);
  assert.equal(texts.length, 2);
  assert.match(texts[0]!, /Linear への接続に 3 回連続で失敗/);
  assert.match(texts[1]!, /Linear への接続が回復しました\*（2026-12-21T09:00:00\.000Z から停止）/);
  assert.equal(store.countEvents(serviceTaskId, opsAlertEvent), 2);
});

test("an integration alert not posted within 24 hours is given up and reported once", async (t) => {
  const { delivery, posts, reports, setSlackDown, setNow } = await fixture(t);
  setSlackDown(true);
  for (let i = 0; i < 3; i++) await delivery.integration("GitLab", false);
  await delivery.cycle();
  setNow("2026-12-22T09:00:01Z");
  setSlackDown(false);
  await delivery.cycle();
  await delivery.cycle();
  assert.equal(posts.length, 0, "the day-old down alert is not posted late");
  const expired = () => reports.filter((r) => /expired/.test(r) && /integration-down:/.test(r));
  assert.equal(expired().length, 1);
  await delivery.integration("GitLab", true);
  await delivery.cycle();
  const texts = integrationTexts(posts);
  assert.equal(texts.length, 1, "the recovery is fresh and still posted");
  assert.match(texts[0]!, /GitLab への接続が回復しました/);
  assert.equal(expired().length, 1);
});

test("an integration alert whose journal row cannot be written is posted directly, once", async (t) => {
  const { store, delivery, posts, reports } = await fixture(t);
  const addEvent = store.addEvent.bind(store);
  t.mock.method(store, "addEvent", (event: Parameters<typeof addEvent>[0]) => {
    if (event.type === "integration_health") throw new Error("disk full");
    return addEvent(event);
  });
  for (let i = 0; i < 3; i++) await delivery.integration("GitLab", false);
  assert.equal(posts.length, 1);
  assert.match(String(posts[0]!.text), /GitLab への接続に 3 回連続で失敗/);
  assert.equal(reports.filter((r) => /could not be journalled: GitLab down/.test(r)).length, 1);
  await delivery.cycle();
  await delivery.cycle();
  await delivery.integration("GitLab", false);
  assert.equal(posts.length, 1, "no later cycle posts it a second time");
  assert.equal(store.countEvents(serviceTaskId, "integration_health"), 0);
  assert.equal(store.countEvents(serviceTaskId, opsAlertEvent), 1);
});

test("a journal read error while deriving integration alerts is logged and does not stop the loop", async (t) => {
  const { store, delivery, posts, reports } = await fixture(t);
  await delivery.cycle();
  const read = store.getEventsOfTypes.bind(store);
  const broken = t.mock.method(
    store,
    "getEventsOfTypes",
    (id: string, types: string[], afterId?: number) => {
      if (types.includes("integration_health")) throw new Error("database is locked");
      return read(id, types, afterId);
    },
  );
  for (let i = 0; i < 3; i++) await delivery.integration("GitLab", false);
  store.addEvent({
    taskId,
    type: "gitlab_candidate_rebased",
    actor: "watcher",
    body: JSON.stringify({ slot: [1, 1], exitCode: 5 }),
  });
  await delivery.cycle();
  const derivationErrors = () =>
    reports.filter((r) => /Integration alerts could not be derived/.test(r)).length;
  assert.equal(derivationErrors(), 2, "once from integration(), once from cycle()");
  assert.deepEqual(
    integrationTexts(posts).map((text) => /再構成を拒否/.test(text)),
    [true],
    "task alerts of the same cycle still go out",
  );
  broken.mock.restore();
  await delivery.cycle();
  assert.equal(posts.length, 2, "the journalled down alert goes out once reads work again");
  assert.match(String(posts[1]!.text), /GitLab への接続に 3 回連続で失敗/);
});

test("a failing post for one integration does not hold back another integration's alerts", async (t) => {
  const { delivery, posts, setSlackDown, setReject } = await fixture(t);
  setSlackDown(true);
  for (let i = 0; i < 3; i++) await delivery.integration("GitLab", false);
  for (let i = 0; i < 3; i++) await delivery.integration("Linear", false);
  await delivery.integration("Linear", true);
  await delivery.cycle();
  setSlackDown(false);
  setReject((message) => /GitLab/.test(String(message.text)));
  await delivery.cycle();
  const texts = integrationTexts(posts);
  assert.equal(texts.length, 2, "GitLab (first in the journal) fails, Linear still goes out");
  assert.match(texts[0]!, /Linear への接続に 3 回連続で失敗/);
  assert.match(texts[1]!, /Linear への接続が回復しました/);
  setReject(() => false);
  await delivery.cycle();
  await delivery.cycle();
  assert.equal(posts.length, 3);
  assert.match(String(posts[2]!.text), /GitLab への接続に 3 回連続で失敗/);
});

test("the delivery reports a flapping integration (down, up, down, up; one integration() and cycle() per 30 s) once per transition", async (t) => {
  const { store, delivery, posts, setNow } = await fixture(t);
  let ms = Date.parse("2026-12-21T09:00:00.000Z");
  for (const ok of [false, false, false, true, false, false, false, true]) {
    setNow(new Date(ms).toISOString());
    await delivery.integration("GitLab", ok);
    await delivery.cycle();
    ms += 30_000;
  }
  await delivery.cycle();
  const texts = integrationTexts(posts);
  assert.equal(texts.length, 4);
  assert.match(texts[0]!, /GitLab への接続に 3 回連続で失敗/);
  assert.match(texts[1]!, /回復しました\*（2026-12-21T09:01:00\.000Z から停止）/);
  assert.match(texts[2]!, /GitLab への接続に 3 回連続で失敗/);
  assert.match(texts[3]!, /回復しました\*（2026-12-21T09:03:00\.000Z から停止）/);
  assert.equal(store.countEvents(serviceTaskId, "integration_health"), 4);
  assert.equal(store.countEvents(serviceTaskId, opsAlertEvent), 4, "four distinct keys");
});

test("a failed integration post is attempted at most once per maintenance window", async (t) => {
  const { delivery, posts, setSlackDown, attempts } = await fixture(t);
  setSlackDown(true);
  // One window: both integration cycles, then the alert cycle (start-watcher.ts order).
  for (let i = 0; i < 3; i++) await delivery.integration("GitLab", false);
  assert.equal(attempts(), 1);
  for (let i = 0; i < 3; i++) await delivery.integration("Linear", false);
  assert.equal(attempts(), 2, "GitLab already failed in this window and is not retried");
  await delivery.cycle();
  assert.equal(attempts(), 2, "the alert cycle retries neither in the same window");
  // Next window: no transition, so only the alert cycle posts: one attempt per integration.
  await delivery.integration("GitLab", false);
  await delivery.integration("Linear", false);
  await delivery.cycle();
  assert.equal(attempts(), 4);
  setSlackDown(false);
  await delivery.cycle();
  assert.equal(attempts(), 6);
  assert.equal(posts.length, 2);
});

// Rows journalled out of `at` order, as after a backward clock step: an old posted row, a recent
// GitLab "down", then an old, never-posted Linear "down" (journal order = id order).
function journalSandwich(store: WatcherStore) {
  const row = (name: string, state: "down" | "up", since: string, at: string) =>
    store.addEvent({
      taskId: serviceTaskId,
      type: "integration_health",
      actor: "watcher",
      body: JSON.stringify({ name, state, since, at, failures: state === "down" ? 3 : 0 }),
    });
  row("GitLab", "up", "2026-12-19T09:00:00.000Z", "2026-12-19T09:05:00.000Z");
  store.addEvent({
    taskId: serviceTaskId,
    type: opsAlertEvent,
    actor: "watcher",
    body: `integration-recovered:${serviceTaskId}:GitLab:2026-12-19T09:00:00.000Z`,
  });
  row("GitLab", "down", "2026-12-21T08:59:00.000Z", "2026-12-21T08:59:00.000Z");
  row("Linear", "down", "2026-12-19T10:00:00.000Z", "2026-12-19T10:00:00.000Z");
}

function countIntegrationRowsRead(t: TestContext, store: WatcherStore) {
  const read = store.getEventsOfTypes.bind(store);
  const rowsRead: number[] = [];
  t.mock.method(store, "getEventsOfTypes", (id: string, types: string[], afterId?: number) => {
    const rows = read(id, types, afterId);
    if (types.includes("integration_health")) rowsRead.push(rows.length);
    return rows;
  });
  return rowsRead;
}

test("a live row between old rows is still posted after a failed attempt; the old rows after it are reported once", async (t) => {
  const { store, delivery, posts, reports, setSlackDown } = await fixture(t);
  journalSandwich(store);
  setSlackDown(true);
  await delivery.cycle();
  assert.equal(posts.length, 0);
  setSlackDown(false);
  await delivery.cycle();
  await delivery.cycle();
  const texts = integrationTexts(posts);
  assert.equal(texts.length, 1, "the live GitLab down is not skipped by the watermark");
  assert.match(texts[0]!, /GitLab への接続に 3 回連続で失敗/);
  assert.deepEqual(
    reports.filter((r) => /expired/.test(r)),
    [
      `Operational alert expired unposted after 24h: integration-down:${serviceTaskId}:Linear:2026-12-19T10:00:00.000Z`,
    ],
  );
});

test("an expired row left behind a live row is re-read each cycle but reported once (settled set)", async (t) => {
  const { store, delivery, posts, reports } = await fixture(t);
  journalSandwich(store);
  const rowsRead = countIntegrationRowsRead(t, store);
  for (let i = 0; i < 3; i++) await delivery.cycle();
  assert.equal(posts.length, 1);
  assert.deepEqual(rowsRead, [3, 2, 2], "only the first old row is retired; the rest is re-read");
  assert.equal(reports.filter((r) => /expired/.test(r)).length, 1);
});

test("integration rows older than 24 hours are read once, then no longer on every cycle", async (t) => {
  const { store, delivery, posts, reports, setNow } = await fixture(t);
  const old = "2026-12-19T09:00:00.000Z";
  for (let i = 0; i < 20; i++) {
    const since = new Date(Date.parse(old) + i * 60_000).toISOString();
    for (const state of ["down", "up"] as const)
      store.addEvent({
        taskId: serviceTaskId,
        type: "integration_health",
        actor: "watcher",
        body: JSON.stringify({ name: "GitLab", state, since, at: since, failures: 3 }),
      });
    // Half of the outages were posted at the time, half never were.
    if (i % 2 === 0)
      store.addEvent({
        taskId: serviceTaskId,
        type: opsAlertEvent,
        actor: "watcher",
        body: `integration-recovered:${serviceTaskId}:GitLab:${since}`,
      });
  }
  const read = store.getEventsOfTypes.bind(store);
  const rowsRead: number[] = [];
  t.mock.method(store, "getEventsOfTypes", (id: string, types: string[], afterId?: number) => {
    const rows = read(id, types, afterId);
    if (types.includes("integration_health")) rowsRead.push(rows.length);
    return rows;
  });
  const expired = () => reports.filter((r) => /expired/.test(r)).length;
  await delivery.cycle();
  await delivery.cycle();
  assert.deepEqual(rowsRead, [40, 0]);
  assert.equal(expired(), 20, "the 10 unposted outages: a down and an up each, reported once");
  assert.equal(posts.length, 0);

  rowsRead.length = 0;
  for (let i = 0; i < 3; i++) await delivery.integration("GitLab", false);
  await delivery.cycle();
  assert.equal(posts.length, 1, "a new outage is still reported");
  assert.deepEqual(rowsRead, [1, 1], "the live row is still read while it is recent");
  setNow("2026-12-22T09:00:01Z");
  rowsRead.length = 0;
  await delivery.cycle();
  await delivery.cycle();
  assert.deepEqual(rowsRead, [1, 0]);
  assert.equal(expired(), 20, "a posted row retires silently");
});

test("a failed trust-boundary gate run is broadcast once per run; passing runs are silent", async (t) => {
  const { delivery, posts, setGate } = await fixture(t);
  setGate({ ok: true, at: "2026-12-21T10:00:00Z" });
  await delivery.cycle();
  assert.equal(posts.length, 0);
  const failed: BoundaryGateState = {
    ok: false,
    at: "2026-12-21T11:00:00Z",
    codexVersion: "codex-cli 9.9.9",
    steps: [
      { name: "instance-check w", ok: true, exit: 0, expectExit: 0 },
      { name: "app-server probe w", ok: false, exit: 1, expectExit: 0 },
    ],
  };
  setGate(failed);
  await delivery.cycle();
  await delivery.cycle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.channel, "C-ops");
  assert.match(
    String(posts[0]!.text),
    /信頼境界の検査が不合格です\*（2026-12-21T11:00:00Z、codex-cli 9.9.9）/,
  );
  assert.match(String(posts[0]!.text), /`app-server probe w`（終了コード 1、期待 0）/);
  setGate({ ...failed, at: "2026-12-21T12:00:00Z" });
  await delivery.cycle();
  assert.equal(posts.length, 2, "a later failing run is a new alert");
});

test("a host restart whose first post fails is posted once on a later cycle", async (t) => {
  const { delivery, posts, setBoot, failSlackOnce } = await fixture(t);
  await delivery.checkHostBoot();
  setBoot({ bootId: "boot-2", bootStartedAt: "2026-12-21T08:06:15Z" });
  failSlackOnce();
  await delivery.checkHostBoot();
  assert.equal(posts.length, 0, "Slack rejected the first attempt");
  await delivery.cycle();
  await delivery.cycle();
  await delivery.checkHostBoot();
  assert.deepEqual(
    posts.map((p) => String(p.text).match(/ホストの再起動を検出しました\*（boot ([\w-]+)/)?.[1]),
    ["boot-2"],
  );
});

test("an unreadable or malformed gate state does not stop task alerts", async (t) => {
  const { store, delivery, posts, setGate } = await fixture(t);
  await delivery.cycle();
  setGate({ ok: false, at: "2026-12-21T11:00:00Z", steps: "garbage" as never });
  store.addEvent({
    taskId,
    type: "gitlab_candidate_rebased",
    actor: "watcher",
    body: JSON.stringify({ slot: [1, 1], exitCode: 5 }),
  });
  await delivery.cycle();
  assert.deepEqual(
    posts.map((p) => /信頼境界/.test(String(p.text)) || /再構成を拒否/.test(String(p.text))),
    [true, true],
  );
});

test("the host boot reader parses boot_id and btime", () => {
  const files: Record<string, string> = {
    "/proc/sys/kernel/random/boot_id": "7c879f31-bb78-417d-9c3a-db820b9d263c\n",
    "/proc/stat": "cpu 1 2 3\nbtime 1797462375\nprocesses 9\n",
  };
  assert.deepEqual(
    readHostBoot((path) => files[path]!),
    { bootId: "7c879f31-bb78-417d-9c3a-db820b9d263c", bootStartedAt: "2026-12-16T23:06:15.000Z" },
  );
  assert.equal(
    readHostBoot(() => ""),
    undefined,
  );
});

test("merge request links point into the task's own project, or are omitted", async (context) => {
  const bindings = await mkdtemp(join(tmpdir(), "ops-bindings-"));
  context.after(() => rm(bindings, { recursive: true, force: true }));
  await writeFile(
    join(bindings, "axiom-self.env"),
    [
      "AXIOM_GITLAB_PROJECT_ID=2",
      "AXIOM_GITLAB_PROJECT_PATH=root/lab-self",
      "AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE=/s/i",
      "AXIOM_GITLAB_READ_TOKEN_FILE=/s/r",
      "AXIOM_GITLAB_GATE_TOKEN_FILE=/s/g",
    ].join("\n"),
  );
  await writeFile(join(bindings, "broken.env"), "AXIOM_POLICY_DIR=/tmp\n");
  const options = opsAlertOptionsFromEnv(
    {
      WATCHER_GITLAB_INSTANCE: "http://127.0.0.1:8929/",
      AXIOM_GITLAB_PROJECT_ID: "1",
      AXIOM_GITLAB_PROJECT_PATH: "root/lab",
      AXIOM_GITLAB_SERVICES_DIR: bindings,
    },
    service,
    "C1",
  );
  const url = options?.mergeRequestUrl;
  assert.equal(url?.(3, 1), "http://127.0.0.1:8929/root/lab/-/merge_requests/3");
  assert.equal(url?.(3, 2), "http://127.0.0.1:8929/root/lab-self/-/merge_requests/3");
  assert.equal(url?.(3, 9), undefined);
  assert.equal(url?.(3, undefined), undefined);
});

test("a journalled Codex quota pause is posted once to the task thread and broadcast to the channel", async (t) => {
  const { store, delivery, posts, setNow } = await fixture(t);
  await delivery.cycle();
  const pause = {
    service,
    issueIdentifier: "ENG-2",
    code: "usageLimitExceeded",
    pausedAt: "2026-12-21T09:00:00.000Z",
    resumeAt: "2026-12-21T11:27:00.000Z",
    resumeSource: "reset_time",
    message: "You’ve hit your usage limit. ... try again at 8:26 PM.",
  };
  // Spelled out (not imported) so the test fails on an assertion where pauses are not handled.
  store.addEvent({
    taskId,
    type: "codex_quota_paused",
    actor: "symphony",
    body: JSON.stringify(pause),
  });
  setNow("2026-12-21T09:01:00Z");
  await delivery.cycle();
  setNow("2026-12-21T10:30:00Z");
  await delivery.cycle();
  assert.equal(posts.length, 1, "one alert for the pause, posted once over repeated cycles");
  assert.match(String(posts[0]!.text), /2026-12-21T11:27:00\.000Z/);
  assert.deepEqual(
    [posts[0]!.channel, posts[0]!.thread_ts, posts[0]!.reply_broadcast],
    ["C-task", "111.1", true],
  );
});
