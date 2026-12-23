import { execFileSync } from "node:child_process";

// The Watcher spawns the verifier and the merge gate from the runtime checkout (AXIOM_ROOT) on
// every verification, so that checkout *is* the trusted verifier. It must be the main branch at
// exactly the reviewed origin/main commit (the operator fast-forwards it after each reviewed
// merge), with no local changes: a feature branch, a local commit or an uncommitted edit there
// would silently become the verifier (Experiment 10, finding F3). Ignored files (node_modules,
// data) do not count. This checks the scripts spawned per verification, not the long-running
// Watcher process, which loads its code at start.
export const RUNTIME_CHECKOUT_EXIT_CODE = 5;

/** Returns why the checkout may not verify, or undefined when it is clean `main` at origin/main. */
export function runtimeCheckoutProblem(root) {
  // GIT_DIR, GIT_WORK_TREE and similar must not redirect the check to another repository.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env }).trim();
  let branch;
  try {
    branch = git("symbolic-ref", "--quiet", "--short", "HEAD");
  } catch {
    return "detached HEAD";
  }
  if (branch !== "main") return `branch ${branch}, not main`;
  let reviewed;
  try {
    reviewed = git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/main");
  } catch {
    return "no origin/main to compare with";
  }
  if (git("rev-parse", "HEAD") !== reviewed) return "HEAD is not origin/main";
  const changes = git("status", "--porcelain", "--untracked-files=normal");
  if (changes) return `uncommitted changes: ${changes.split("\n").slice(0, 3).join(", ")}`;
  return undefined;
}
