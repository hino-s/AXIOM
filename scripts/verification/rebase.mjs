import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mechanical re-base of a verified-ahead candidate whose target branch advanced. The Evidence Gate
// only merges a single commit whose parent is the current target head, and automatic rebase is
// disabled, so a candidate prepared on an older main can never land. This rebuilds the same
// candidate on the new main: target tree + the candidate's own policy-path blobs, one commit.
// Nothing is merged here; the new head is verified from scratch like any other candidate.
//
// Refuses (status != "rebased") when the result would not be the same change:
//   not-stale      the candidate's parent is already the target head
//   unexpected     the candidate is not one commit on an ancestor of the target head
//   out-of-scope   the candidate changes files outside the policy paths
//   conflict       the target changed one of the candidate's policy paths since the candidate base
export function rebaseCandidate({ repository, head, target, paths, message }) {
  const git = (args, options = {}) =>
    execFileSync("git", ["-C", repository, ...args], { encoding: "utf8", ...options }).trim();
  const parents = git(["rev-list", "--parents", "-n", "1", head]).split(" ").slice(1);
  if (parents.length !== 1) return { status: "unexpected" };
  const [parent] = parents;
  if (parent === target) return { status: "not-stale" };
  try {
    git(["merge-base", "--is-ancestor", parent, target]);
  } catch {
    return { status: "unexpected" };
  }
  const changed = git(["diff", "--name-only", "--no-renames", parent, head])
    .split("\n")
    .filter(Boolean);
  if (changed.length === 0 || changed.some((path) => !paths.includes(path)))
    return { status: "out-of-scope" };
  const blob = (commit, path) => {
    try {
      return git(["rev-parse", `${commit}:${path}`]);
    } catch {
      return undefined;
    }
  };
  const files = paths.filter((path) => blob(parent, path) !== blob(target, path));
  if (files.length) return { status: "conflict", files, base: target };

  const scratch = mkdtempSync(join(tmpdir(), "axiom-rebase-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") };
    git(["read-tree", target], { env });
    for (const path of paths) {
      const id = blob(head, path);
      if (id === undefined) git(["update-index", "--force-remove", "--", path], { env });
      else git(["update-index", "--add", "--cacheinfo", `100644,${id},${path}`], { env });
    }
    const tree = git(["write-tree"], { env });
    const author = git(["log", "-1", "--format=%an%x00%ae%x00%aI", head]).split("\0");
    const rebased = git(["commit-tree", tree, "-p", target, "-m", message], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: author[0],
        GIT_AUTHOR_EMAIL: author[1],
        GIT_AUTHOR_DATE: author[2],
        GIT_COMMITTER_NAME: "AXIOM Rebase",
        GIT_COMMITTER_EMAIL: "rebase@axiom.invalid",
      },
    });
    return { status: "rebased", head: rebased, from: head, base: target, previousBase: parent };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function resetConflictWorkspace({ git, base, target }) {
  if (!/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(target))
    throw new Error("ベース SHA が不正です");
  git(["merge-base", "--is-ancestor", base, target]);
  for (const entry of [".agents", ".codex"]) {
    if (git(["ls-tree", "--name-only", target, "--", entry]).trim())
      throw new Error("対象ブランチに禁止された設定があります");
  }
  git(["reset", "--hard", target]);
  git(["clean", "-fd"]);
}

export function rebaseRefusal(result, head, slot) {
  return {
    rebased: false,
    reason: result.status,
    head,
    slot,
    ...(result.status === "conflict" ? { files: result.files, base: result.base } : {}),
  };
}
