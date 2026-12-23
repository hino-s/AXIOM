import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./deps-relink.sh", import.meta.url));

// A miniature pnpm layout: workspace links (relative), a hoisted workspace link, and external
// packages (direct and hoisted) that must stay inside the dependency root.
function layout(context, { extra } = {}) {
  const root = mkdtempSync(join(tmpdir(), "axiom-relink-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of [
    "config",
    "watcher/node_modules",
    "node_modules/.pnpm/debug@4/node_modules/debug",
    "node_modules/.pnpm/node_modules",
  ])
    mkdirSync(join(root, dir), { recursive: true });
  symlinkSync("../../config", join(root, "watcher/node_modules/axiom-config"));
  symlinkSync("../config", join(root, "node_modules/axiom-config"));
  symlinkSync("../../../watcher", join(root, "node_modules/.pnpm/node_modules/axiom-watcher"));
  symlinkSync(".pnpm/debug@4/node_modules/debug", join(root, "node_modules/debug"));
  symlinkSync("../debug@4/node_modules/debug", join(root, "node_modules/.pnpm/node_modules/debug"));
  extra?.(root);
  const run = () =>
    spawnSync("sh", [script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, DEPS_ROOT: root, WORKSPACES: "config watcher" },
    });
  return { root, run };
}

test("only links resolving to a workspace directory move to /trial; the check passes whatever the order", (context) => {
  const { root, run } = layout(context);
  // Links that sort last are external: the old self-check returned 1 in that case.
  symlinkSync(".pnpm/debug@4/node_modules/debug", join(root, "node_modules/zzz-last"));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(join(root, "watcher/node_modules/axiom-config")), "/trial/config");
  assert.equal(readlinkSync(join(root, "node_modules/axiom-config")), "/trial/config");
  assert.equal(
    readlinkSync(join(root, "node_modules/.pnpm/node_modules/axiom-watcher")),
    "/trial/watcher",
  );
  assert.equal(
    readlinkSync(join(root, "node_modules/.pnpm/node_modules/debug")),
    "../debug@4/node_modules/debug",
  );
  assert.equal(readlinkSync(join(root, "node_modules/debug")), ".pnpm/debug@4/node_modules/debug");
  assert.match(result.stdout, /relinked: 3/);
});

test("a link into /trial that is not a workspace fails the build", (context) => {
  const { run } = layout(context, {
    extra: (root) =>
      symlinkSync("/trial/debug", join(root, "node_modules/.pnpm/node_modules/evil")),
  });
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unexpected \/trial link/);
});

test("a workspace link outside node_modules that still resolves to the workspace copy fails the build", (context) => {
  const { run } = layout(context, {
    extra: (root) => symlinkSync("config", join(root, "config-alias")),
  });
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /workspace link not rewritten/);
});
