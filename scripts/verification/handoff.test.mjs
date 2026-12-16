import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchIssueState, isHandedOff } from "./handoff.mjs";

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
