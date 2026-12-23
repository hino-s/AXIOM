import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scripts = fileURLToPath(new URL(".", import.meta.url));

// The Watcher passes the task id; its instance part selects the GitLab binding. A task of an
// instance without a binding must be refused before any GitLab, DB or policy access, never run
// against the project of lab.env.
for (const script of ["gitlab-verification-job.mjs", "gitlab-rebase-candidate.mjs"]) {
  test(`${script} refuses a task whose instance has no GitLab binding`, (context) => {
    const bindings = mkdtempSync(join(tmpdir(), "axiom-bindings-"));
    context.after(() => rmSync(bindings, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, [join(scripts, script), "axiom-self:AXL-1"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        AXIOM_SERVICE: "axiom-lab",
        AXIOM_GITLAB_INSTANCE: "http://127.0.0.1:8929",
        AXIOM_GITLAB_PROJECT_ID: "1",
        AXIOM_GITLAB_PROJECT_PATH: "root/trust-boundary-lab-axl-07b",
        AXIOM_GITLAB_SERVICES_DIR: bindings,
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no binding for service axiom-self/);
  });
}
