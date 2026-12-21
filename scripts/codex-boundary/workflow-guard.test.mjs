import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { frontMatter } from "./instance-check.mjs";

// The lab before_run hook must refuse to launch Codex when Codex project configuration is present
// in the workspace: the unsandboxed App Server loads it for trusted workspaces (probed 2026-12-21).
const workflow = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../symphonies/axiom-lab/elixir/WORKFLOW.md",
);
const hook = String(frontMatter(readFileSync(workflow, "utf8")).hooks.before_run);
const loopStart = hook.indexOf("for entry in .codex .agents");
const guard = `${hook.slice(loopStart, hook.indexOf("\ndone", loopStart) + "\ndone".length)}\nexit 0\n`;

const run = (make) => {
  const dir = mkdtempSync("/var/tmp/axiom-guard-test-");
  try {
    make(dir);
    return spawnSync("sh", ["-c", guard], { cwd: dir, encoding: "utf8" }).status;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("the guard precedes the launch reservation", () => {
  assert.ok(hook.indexOf("for entry in .codex .agents") < hook.indexOf("reserve-gitlab-launch"));
  // The workspace is registered untrusted before anything else, and a failure refuses the launch.
  assert.ok(hook.indexOf('workspace-trust.mjs" register') < hook.indexOf("for entry in .codex"));
  assert.match(
    hook,
    /if ! node "\$AXIOM_ROOT\/scripts\/codex-boundary\/workspace-trust\.mjs" register "\$PWD"; then\n[^\n]*\n\s*exit 1/,
  );
  // ...and again after a successful reservation, right before the hook lets Codex start.
  const success = hook.slice(hook.indexOf("reserve-gitlab-launch"));
  assert.ok(success.indexOf('workspace-trust.mjs" register') < success.indexOf("exit 0"));
  assert.ok(success.indexOf('workspace-trust.mjs" register') > 0);
});

test("a clean workspace passes the guard", () => {
  assert.equal(
    run((d) => writeFileSync(path.join(d, "AGENTS.md"), "x")),
    0,
  );
});

test("any .codex or .agents entry refuses the launch", () => {
  for (const entry of [".codex", ".agents"]) {
    assert.equal(
      run((d) => mkdirSync(path.join(d, entry))),
      1,
      `${entry} dir`,
    );
    assert.equal(
      run((d) => writeFileSync(path.join(d, entry), "")),
      1,
      `${entry} file`,
    );
    assert.equal(
      run((d) => symlinkSync("/nonexistent", path.join(d, entry))),
      1,
      `${entry} dangling link`,
    );
    assert.equal(
      run((d) => symlinkSync("/var/tmp", path.join(d, entry))),
      1,
      `${entry} link`,
    );
  }
});
