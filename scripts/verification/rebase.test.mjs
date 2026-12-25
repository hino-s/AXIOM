import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  readFileSync,
  symlinkSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { rebaseCandidate, rebaseRefusal } from "./rebase.mjs";

// 07B: AXL-2 and AXL-3 were prepared on the same main; after AXL-2 merged, the gate refused AXL-3
// (unexpected-parent) and nothing could re-base it.
function repository(context) {
  const root = mkdtempSync(join(tmpdir(), "axiom-rebase-test-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "agent",
        GIT_AUTHOR_EMAIL: "agent@example.invalid",
        GIT_COMMITTER_NAME: "agent",
        GIT_COMMITTER_EMAIL: "agent@example.invalid",
      },
    }).trim();
  const write = (path, text) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "--quiet", "-b", "main");
  write("src/slug.ts", "stub slug\n");
  write("src/duration.ts", "stub duration\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "seed");
  const seed = git("rev-parse", "HEAD");
  const commitOn = (base, files, message) => {
    git("checkout", "--quiet", "--detach", base);
    for (const [path, text] of Object.entries(files)) write(path, text);
    git("add", ".");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { root, git, seed, commitOn };
}

const paths = ["src/slug.ts"];

test("a stale candidate is rebuilt on the new target with only its own files", (context) => {
  const { root, git, seed, commitOn } = repository(context);
  const merged = commitOn(seed, { "src/duration.ts": "duration done\n" }, "other ticket");
  const candidate = commitOn(seed, { "src/slug.ts": "slug done\n" }, "AXL-3: autonomous candidate");
  const result = rebaseCandidate({
    repository: root,
    head: candidate,
    target: merged,
    paths,
    message: "AXL-3: autonomous candidate\n\nRebased-from: " + candidate,
  });
  assert.equal(result.status, "rebased");
  assert.equal(result.previousBase, seed);
  assert.equal(git("rev-list", "--parents", "-n", "1", result.head), `${result.head} ${merged}`);
  assert.equal(git("show", `${result.head}:src/slug.ts`), "slug done");
  assert.equal(git("show", `${result.head}:src/duration.ts`), "duration done", "target files kept");
  assert.equal(git("diff", "--name-only", merged, result.head), "src/slug.ts");
  assert.equal(git("log", "-1", "--format=%an", result.head), "agent", "authorship preserved");
});

test("a candidate is not rebased when the target touched its files or it is not stale", (context) => {
  const { root, seed, commitOn } = repository(context);
  const candidate = commitOn(seed, { "src/slug.ts": "slug done\n" }, "candidate");
  const touched = commitOn(seed, { "src/slug.ts": "someone else\n" }, "conflicting");
  const args = { repository: root, paths, message: "m" };
  assert.equal(rebaseCandidate({ ...args, head: candidate, target: touched }).status, "conflict");
  assert.equal(rebaseCandidate({ ...args, head: candidate, target: seed }).status, "not-stale");
});

test("a candidate outside the policy paths or not on the target history is refused", (context) => {
  const { root, seed, commitOn } = repository(context);
  const merged = commitOn(seed, { "src/other.ts": "x\n" }, "other");
  const wide = commitOn(seed, { "src/slug.ts": "s\n", "src/duration.ts": "d\n" }, "too wide");
  const args = { repository: root, paths, message: "m" };
  assert.equal(rebaseCandidate({ ...args, head: wide, target: merged }).status, "out-of-scope");
  const unrelated = commitOn(merged, { "src/slug.ts": "s\n" }, "on a side branch");
  const side = commitOn(seed, { "src/duration.ts": "side\n" }, "side");
  assert.equal(rebaseCandidate({ ...args, head: unrelated, target: side }).status, "unexpected");
});

test("競合の拒否理由と対象ファイルを返す", (context) => {
  const { root, seed, commitOn } = repository(context);
  const head = commitOn(seed, { "src/slug.ts": "A" }, "a");
  const target = commitOn(seed, { "src/slug.ts": "B" }, "b");
  const result = rebaseCandidate({ repository: root, head, target, paths, message: "m" });
  assert.deepEqual(rebaseRefusal(result, head, [1, 1]), {
    rebased: false,
    reason: "conflict",
    head,
    slot: [1, 1],
    files: paths,
    base: target,
  });
  assert.deepEqual(result.files, paths);
  assert.equal(result.base, target);
});

test("publish atomically, verify reuse, refuse tampered content and symlinks", async (t) => {
  const { publishBase } = await import("./conflict.mjs");
  const { root, seed, git } = repository(t);
  const bare = join(root, "trusted.git");
  git("clone", "--bare", root, bare);
  const workspace = join(root, "ticket");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "draft"), "keep");
  const publish = () => publishBase(bare, seed, workspace);
  const dir = join(workspace, ".axiom-base-" + seed);
  symlinkSync(root, dir);
  assert.throws(publish);
  assert.equal(readFileSync(join(workspace, "draft"), "utf8"), "keep");
  rmSync(dir);
  mkdirSync(dir);
  assert.throws(publish);
  assert.deepEqual(readdirSync(dir), []);
  rmSync(dir, { recursive: true });
  publish();
  publish();
  assert.deepEqual(readdirSync(dir), ["src"]);
  writeFileSync(join(dir, paths[0]), "edited");
  assert.throws(publish);
  assert.equal(readFileSync(join(dir, paths[0]), "utf8"), "edited");
});
test("bounded busy retry", async () => {
  const { retryBusy } = await import("./conflict.mjs");
  let count = 0;
  const busy = () => {
    count++;
    throw Object.assign(Error("busy"), { code: "SQLITE_BUSY" });
  };
  await assert.rejects(retryBusy(busy), /busy/);
  assert.equal(count, 3);
  count = 0;
  assert.equal(await retryBusy(() => (count ? 42 : busy())), 42);
});
test("patch preserves upstream, refuses stale input, wrong paths, old run and reuse", async (t) => {
  const { submitPatch } = await import("./conflict.mjs");
  const { root, git, seed, commitOn } = repository(t);
  const head = commitOn(seed, { [paths[0]]: "old\n" }, "candidate");
  git("branch", "lab", head);
  const base = commitOn(seed, { [paths[0]]: "upstream\n" }, "upstream");
  git("branch", "-f", "main", base);
  const patch = join(root, "patch");
  const submit = (current = true) =>
    submitPatch({
      remote: root,
      branch: "lab",
      target: "main",
      base,
      head,
      paths,
      patch,
      current: typeof current === "function" ? current : async () => current,
    });
  writeFileSync(patch, "");
  await assert.rejects(submit(), /空/);
  for (const [path, line, reason] of [
    [paths[0], "stub slug", /適用/],
    ["src/duration.ts", "stub duration", /許可/],
    [paths[0], "upstream", /実行 ID/],
  ]) {
    writeFileSync(patch, `--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n ${line}\n+new\n`);
    await assert.rejects(submit(line !== "upstream"), reason);
    assert.equal(git("rev-parse", "lab"), head);
  }
  git("branch", "-f", "main", seed);
  await assert.rejects(submit(), /移動/);
  git("branch", "-f", "main", base);
  const published = ".axiom-base-" + base;
  const work = "work-g1-a2";
  const { publishBase } = await import("./conflict.mjs");
  publishBase(root, base, root);
  cpSync(join(root, published), join(root, work), { recursive: true });
  writeFileSync(join(root, work, paths[0]), "upstream\nnew\n");
  const diff = spawnSync("diff", ["-ruN", published, work], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(diff.status, 1);
  writeFileSync(patch, diff.stdout);
  await assert.rejects(
    submit(async () => {
      git("branch", "-f", "lab", seed);
      return true;
    }),
    /更新/,
  );
  assert.equal(git("rev-parse", "lab"), seed);
  git("branch", "-f", "lab", head);
  await submit();
  assert.equal(git("show", "lab:" + paths[0]), "upstream\nnew");
  assert.equal(git("rev-parse", "lab^"), base);
  await assert.rejects(submit());
  assert.equal(readFileSync(join(root, paths[0]), "utf8"), "upstream\n");
});
