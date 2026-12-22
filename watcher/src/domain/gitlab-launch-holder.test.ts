import assert from "node:assert/strict";
import { test } from "node:test";

import { parseLaunchHolder, supersededProof, type LaunchHolder } from "./gitlab-launch-holder.ts";

const runA = "a".repeat(32);
const runB = "b".repeat(32);
const holder: LaunchHolder = {
  slot: [1, 1],
  bootId: "boot-1",
  symphony: { pid: 100, startTicks: "5000" },
  runId: runA,
};
const current = (overrides: Record<string, unknown> = {}) => ({
  bootId: "boot-1",
  symphony: { pid: 100, startTicks: "5000" },
  runId: runB,
  processAlive: () => true,
  foreignWorkspaceProcesses: [] as number[],
  ...overrides,
});

test("a later run in the same Symphony process supersedes the recorded run", () => {
  assert.match(supersededProof(holder, current())!, /superseded by run b+ in the same Symphony/);
});

test("the same run (Symphony retrying its own hook) is never superseded", () => {
  assert.equal(supersededProof(holder, current({ runId: runA })), undefined);
});

test("a restarted Symphony proves the holder exited only if the old process is gone", () => {
  const restarted = { symphony: { pid: 200, startTicks: "9000" } };
  assert.match(
    supersededProof(holder, current({ ...restarted, processAlive: () => false }))!,
    /Symphony process 100 \(start 5000\) that held the slot has exited/,
  );
  // Another Symphony process that is still alive may still be running the recorded run.
  assert.equal(
    supersededProof(holder, current({ ...restarted, processAlive: () => true })),
    undefined,
  );
});

test("a reused pid with another start time is a different process", () => {
  const reused = { symphony: { pid: 100, startTicks: "9999" }, processAlive: () => false };
  assert.match(supersededProof(holder, current(reused))!, /has exited/);
});

test("a reboot proves the holder exited", () => {
  assert.match(supersededProof(holder, current({ bootId: "boot-2" }))!, /host rebooted/);
});

test("any foreign process in the workspace blocks every proof", () => {
  for (const overrides of [
    {},
    { bootId: "boot-2" },
    { symphony: { pid: 200, startTicks: "1" }, processAlive: () => false },
  ])
    assert.equal(
      supersededProof(holder, current({ ...overrides, foreignWorkspaceProcesses: [4242] })),
      undefined,
    );
});

test("without a holder record (legacy reservation) nothing is proven", () => {
  assert.equal(supersededProof(undefined, current({ bootId: "boot-2" })), undefined);
});

test("holder records are parsed strictly", () => {
  assert.deepEqual(parseLaunchHolder(JSON.stringify(holder)), holder);
  for (const bad of [
    "garbage",
    JSON.stringify({ ...holder, runId: "short" }),
    JSON.stringify({ ...holder, slot: [1] }),
    JSON.stringify({ ...holder, symphony: { pid: "100", startTicks: "5000" } }),
    JSON.stringify({ ...holder, bootId: "" }),
  ])
    assert.equal(parseLaunchHolder(bad), undefined, bad);
});
