import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { rebaseCandidate, rebaseRefusal, resetConflictWorkspace } from "./rebase.mjs";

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

test("競合した作業ツリーを新しい main に戻す", (context) => {
  const { root, seed, commitOn, git } = repository(context);
  const target = commitOn(seed, { "src/slug.ts": "new main" }, "new");
  commitOn(seed, { "src/slug.ts": "old branch" }, "old");
  writeFileSync(join(root, "src/slug.ts"), "dirty");
  resetConflictWorkspace({ git: (args) => git(...args), base: target, target });
  assert.equal(git("rev-parse", "HEAD"), target);
  assert.equal(git("status", "--porcelain"), "");
});

for (const entry of [".agents", ".codex", "diverged"])
  test("reset refuses " + entry, (context) => {
    const { seed, git, commitOn } = repository(context);
    const target = commitOn(seed, { [entry + "/file"]: "x" }, "target");
    const old = commitOn(seed, { "src/slug.ts": "old" }, "old");
    assert.throws(() =>
      resetConflictWorkspace({
        git: (args) => git(...args),
        base: entry === "diverged" ? old : seed,
        target,
      }),
    );
    assert.equal(git("rev-parse", "HEAD"), old);
  });

test("reset removes untracked files and restores the exact advanced main tree", (context) => {
  const { root, seed, git, commitOn } = repository(context);
  const target = commitOn(seed, { "src/new": "new" }, "target");
  commitOn(seed, { "src/obsolete": "old" }, "old");
  writeFileSync(join(root, "scratch"), "untracked");
  resetConflictWorkspace({ git: (args) => git(...args), base: seed, target });
  assert.equal(git("write-tree"), git("rev-parse", target + "^{tree}"));
  assert.equal(git("status", "--porcelain"), "");
});
