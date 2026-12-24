import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { codexQuotaPausedEvent, parseCodexQuotaPause } from "../domain/codex-quota-pause.ts";
import { taskIdFor } from "../persistence/store.ts";
import { recordCodexQuotaPauses } from "./codex-quota-pause.ts";
import { runOnce } from "./run-once.ts";
import {
  dataUrl,
  fakeSlackClient,
  linearTeams,
  runtimeConfig,
  withStore,
} from "./runner.test-support.ts";

const service = "service-a";
// The field Symphony's /api/v1/state carries while dispatch is paused (orchestrator.ex).
const pause = {
  code: "usageLimitExceeded",
  message: "You’ve hit your usage limit. ... try again at 12:26 PM.",
  issue_identifier: "ENG-7",
  paused_at: "2026-12-24T01:07:48Z",
  resume_at: "2026-12-24T03:27:00Z",
  resume_source: "reset_time",
};
const snapshot = (codexQuotaPause: unknown) => ({
  running: [],
  retrying: [
    {
      issue_identifier: "ENG-7",
      attempt: 1,
      error: "codex account quota exhausted (usageLimitExceeded); dispatch paused until …",
    },
  ],
  blocked: [],
  codex_quota_pause: codexQuotaPause,
});

describe("Codex quota pause journal", () => {
  it("accepts only a well-formed pause of an account-level quota code", () => {
    assert.deepEqual(parseCodexQuotaPause(service, pause), {
      service,
      issueIdentifier: "ENG-7",
      code: "usageLimitExceeded",
      pausedAt: "2026-12-24T01:07:48.000Z",
      resumeAt: "2026-12-24T03:27:00.000Z",
      resumeSource: "reset_time",
      message: pause.message,
    });
    for (const broken of [
      undefined,
      null,
      "paused",
      { ...pause, code: "rateLimitExceeded" },
      { ...pause, issue_identifier: "../ENG-7" },
      { ...pause, issue_identifier: undefined },
      { ...pause, paused_at: "yesterday" },
      { ...pause, resume_at: "2026-12-24T00:00:00Z" },
      { ...pause, resume_source: "guess" },
    ])
      assert.equal(parseCodexQuotaPause(service, broken), undefined, JSON.stringify(broken));
    assert.equal(
      parseCodexQuotaPause(service, { ...pause, message: "x".repeat(1000) })?.message.length,
      300,
    );
  });

  it("journals each pause once, on the task whose run detected it", async () => {
    await withStore(async (store) => {
      const config = runtimeConfig({
        services: [{ name: service, url: "http://unused.test", linearTeam: "workspace-a-eng" }],
        linearTeams: linearTeams(),
      });
      store.syncDefinitions(config.services, config.linearTeams);
      const taskId = taskIdFor(service, "ENG-7");

      // No task yet: nothing to attach the row to.
      assert.equal(recordCodexQuotaPauses(store, { [service]: snapshot(pause) }), 0);
      store.replaceSnapshots({ [service]: snapshot(pause) });
      assert.equal(recordCodexQuotaPauses(store, { [service]: snapshot(pause) }), 1);
      // Every poll during the pause reports it again: nothing new to record.
      assert.equal(recordCodexQuotaPauses(store, { [service]: snapshot(pause) }), 0);
      // A later reset announced during the same pause extends it: recorded once, so the stall
      // suppression uses the new end (ops-alerts.ts still raises a single alert per pausedAt).
      const extended = { ...pause, resume_at: "2026-12-24T05:00:00Z" };
      assert.equal(recordCodexQuotaPauses(store, { [service]: snapshot(extended) }), 1);
      assert.equal(recordCodexQuotaPauses(store, { [service]: snapshot(extended) }), 0);
      assert.equal(recordCodexQuotaPauses(store, { [service]: snapshot(undefined) }), 0);
      assert.equal(
        recordCodexQuotaPauses(store, { [service]: snapshot({ ...pause, code: "x" }) }),
        0,
      );
      // A new pause after the reset is a new episode.
      assert.equal(
        recordCodexQuotaPauses(store, {
          [service]: snapshot({
            ...pause,
            paused_at: "2026-12-24T03:28:10Z",
            resume_at: "2026-12-24T04:28:10Z",
          }),
        }),
        1,
      );
      const rows = store.getEventsOfTypes(taskId, [codexQuotaPausedEvent]);
      assert.equal(rows.length, 3);
      assert.deepEqual(
        rows.map((row) => JSON.parse(row.body!).resumeAt),
        ["2026-12-24T03:27:00.000Z", "2026-12-24T05:00:00.000Z", "2026-12-24T04:28:10.000Z"],
      );
    });
  });

  it("is recorded by the polling cycle from the Symphony state snapshot", async (context) => {
    await withStore(async (store) => {
      const nativeFetch = globalThis.fetch;
      context.mock.method(globalThis, "fetch", async (url: string | URL, options?: RequestInit) => {
        if (String(url).startsWith("data:")) return nativeFetch(url, options);
        return new Response("offline", { status: 503 });
      });
      const config = runtimeConfig({
        services: [{ name: service, url: dataUrl(snapshot(pause)), linearTeam: "workspace-a-eng" }],
        linearTeams: linearTeams(),
      });
      store.syncDefinitions(config.services, config.linearTeams);
      context.mock.method(console, "warn", () => undefined);
      context.mock.method(console, "error", () => undefined);

      for (let cycle = 0; cycle < 2; cycle++)
        await runOnce({ config, store, slackClient: fakeSlackClient([]), slackChannelId: "C123" });

      const rows = store.getEventsOfTypes(taskIdFor(service, "ENG-7"), [codexQuotaPausedEvent]);
      assert.equal(rows.length, 1);
      assert.equal(JSON.parse(rows[0]!.body!).code, "usageLimitExceeded");
    });
  });
});
