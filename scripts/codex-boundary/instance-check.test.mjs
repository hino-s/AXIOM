import assert from "node:assert/strict";
import test from "node:test";
import { checkWorkflow } from "./instance-check.mjs";
import { codexProfileArgs } from "./profile.mjs";

const home = "/home/tester";
const shq = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const [d, def, s, sel] = codexProfileArgs(home);
const good = () => ({
  tracker: {
    required_labels: ["axiom:run"],
    excluded_labels: ["kind:incident", "kind:observation"],
  },
  codex: {
    command: `codex --config shell_environment_policy.inherit=core ${d} ${shq(def)} ${s} ${shq(sel)} app-server`,
    approval_policy: "never",
    permission_profile: "axiom-candidate",
  },
});

test("an instance with the profile and the execution labels passes", () => {
  assert.deepEqual(checkWorkflow(good(), home), []);
});

test("a sandbox override on the instance fails (it silently replaces the profile)", () => {
  const c = good();
  c.codex.thread_sandbox = "workspace-write";
  c.codex.turn_sandbox_policy = { type: "workspaceWrite" };
  assert.equal(checkWorkflow(c, home).length, 2);
});

test("a missing or different profile fails", () => {
  const c = good();
  delete c.codex.permission_profile;
  assert.match(checkWorkflow(c, home).join("\n"), /permission_profile/);
});

test("a drifted allowlist on the command fails", () => {
  const c = good();
  c.codex.command = c.codex.command.replace(
    `"${home}/.codex/plugins"="read",`,
    `"${home}"="read",`,
  );
  assert.match(checkWorkflow(c, home).join("\n"), /does not define the axiom-candidate profile/);
});

test("an instance that does not require the execution label fails", () => {
  const c = good();
  c.tracker.required_labels = [];
  assert.match(checkWorkflow(c, home).join("\n"), /required_labels must include axiom:run/);
});

test("an instance that does not exclude incident and observation records fails", () => {
  const c = good();
  c.tracker.excluded_labels = ["kind:incident"];
  assert.match(checkWorkflow(c, home).join("\n"), /excluded_labels must include kind:observation/);
});
