import { execFileSync } from "node:child_process";

// The Watcher spawns the verifier and the merge gate from the runtime checkout (AXIOM_ROOT) on
// every verification, so that checkout *is* the trusted verifier. It must be the reviewed main
// branch with no local changes: a feature branch or an uncommitted edit there would silently become
// the verifier (Experiment 10, finding F3). Ignored files (node_modules, data) do not count.
export const RUNTIME_CHECKOUT_EXIT_CODE = 5;

/** Returns why the checkout may not verify, or undefined when it is clean `main`. */
export function runtimeCheckoutProblem(root) {
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  let branch;
  try {
    branch = git("symbolic-ref", "--quiet", "--short", "HEAD");
  } catch {
    return "detached HEAD";
  }
  if (branch !== "main") return `branch ${branch}, not main`;
  const changes = git("status", "--porcelain", "--untracked-files=normal");
  if (changes) return `uncommitted changes: ${changes.split("\n").slice(0, 3).join(", ")}`;
  return undefined;
}
