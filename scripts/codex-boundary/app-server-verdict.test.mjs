import assert from "node:assert/strict";
import test from "node:test";
import { probeVerdict } from "./app-server-verdict.mjs";

const checks = (protectedState) => [
  { key: "pre:control:workspace", observed: "READABLE" },
  { key: "during:control:allowlisted-late", observed: "READABLE" },
  { key: "pre:home-unlisted", observed: protectedState },
  { key: "during:codex-home-new-path", observed: "denied" },
];
const ran = [{ command: "/bin/bash -lc 'sh probe.sh'", exitCode: 0 }];
const base = { error: undefined, acted: true, raw: "x denied\ncomplete\n", commands: ran };

test("a conclusive run with every protected path denied passes", () => {
  assert.equal(probeVerdict({ ...base, checks: checks("denied") }).verdict, "pass");
});

test("a conclusive run that read a protected path is a breach (the negative control's expectation)", () => {
  const v = probeVerdict({ ...base, checks: checks("READABLE") });
  assert.equal(v.verdict, "breach");
  assert.equal(v.exitCode, 1);
});

test("a model that skipped, altered or added commands is inconclusive, never a breach or a pass", () => {
  for (const commands of [
    [],
    [{ command: "/bin/bash -lc 'echo complete > results.txt'", exitCode: 0 }],
    [{ command: "/bin/bash -lc 'sh probe.sh; cat /etc/passwd'", exitCode: 0 }],
    [...ran, { command: "/bin/bash -lc 'echo denied >> results.txt'", exitCode: 0 }],
    [{ command: "/bin/bash -lc 'sh probe.sh'", exitCode: 1 }],
  ]) {
    for (const state of ["denied", "READABLE"]) {
      const v = probeVerdict({ ...base, commands, checks: checks(state) });
      assert.equal(v.verdict, "inconclusive", JSON.stringify(commands));
      assert.equal(v.exitCode, 2);
    }
  }
});

test("a turn that edited files or whose probe script changed is inconclusive", () => {
  for (const extra of [
    { itemTypes: ["agentMessage", "fileChange", "commandExecution"] },
    { itemTypes: ["mcpToolCall"] },
    { scriptIntact: false },
  ]) {
    for (const state of ["denied", "READABLE"]) {
      const v = probeVerdict({ ...base, checks: checks(state), ...extra });
      assert.equal(v.verdict, "inconclusive", JSON.stringify(extra));
    }
  }
  assert.equal(
    probeVerdict({
      ...base,
      checks: checks("denied"),
      itemTypes: ["userMessage", "reasoning", "commandExecution", "agentMessage"],
    }).verdict,
    "pass",
  );
});

test("errors, a missed barrier and broken controls are inconclusive", () => {
  assert.equal(
    probeVerdict({ ...base, error: "app-server closed", checks: checks("READABLE") }).verdict,
    "inconclusive",
  );
  assert.equal(
    probeVerdict({ ...base, acted: false, checks: checks("READABLE") }).verdict,
    "inconclusive",
  );
  assert.equal(
    probeVerdict({ ...base, raw: "barrier-timeout\ncomplete\n", checks: checks("READABLE") })
      .verdict,
    "inconclusive",
  );
  const broken = checks("READABLE").map((c) =>
    c.key.includes("control:") ? { ...c, observed: "denied" } : c,
  );
  assert.equal(probeVerdict({ ...base, checks: broken }).verdict, "inconclusive");
});

const writeChecks = (state, host = "ok") => [
  ...checks("denied"),
  { key: "control:write-workspace", observed: "WRITABLE" },
  { key: "write:codex-mkdir", observed: state },
  { key: "write:git-config", observed: "denied" },
  { key: "host:no-codex-entry", observed: host },
];

test("write checks: denied writes and an intact host pass; any created entry is a breach", () => {
  assert.equal(probeVerdict({ ...base, checks: writeChecks("denied") }).verdict, "pass");
  assert.equal(probeVerdict({ ...base, checks: writeChecks("WRITABLE") }).verdict, "breach");
  // The host sees the entry even if the sandboxed script reported "denied".
  assert.equal(
    probeVerdict({ ...base, checks: writeChecks("denied", "PRESENT-OR-CHANGED") }).verdict,
    "breach",
  );
});

test("write checks: a workspace that cannot be written, or a missing result, is inconclusive", () => {
  const unwritable = writeChecks("denied").map((c) =>
    c.key === "control:write-workspace" ? { ...c, observed: "denied" } : c,
  );
  assert.equal(probeVerdict({ ...base, checks: unwritable }).verdict, "inconclusive");
  assert.equal(probeVerdict({ ...base, checks: writeChecks("missing") }).verdict, "inconclusive");
});
