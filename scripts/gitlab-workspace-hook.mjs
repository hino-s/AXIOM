import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

import { loadPolicy } from "./verification/policy.mjs";

// Trusted Symphony workspace hook for GitLab-bound tickets.
//   clone   (after_create): clone the lab project into the empty ticket workspace.
//   submit  (after_run):    turn the agent's edits to policy-allowed files into exactly one commit
//                           on top of the current main and push it to the ticket's MR branch.
// Codex's sandbox cannot write .git or read the implementer credential; only this hook pushes.
const [action] = process.argv.slice(2);
const env = process.env;
const identifier = basename(process.cwd());
const instance = new URL(env.AXIOM_GITLAB_INSTANCE ?? "");
const { AXIOM_GITLAB_PROJECT_PATH: projectPath, AXIOM_POLICY_DIR: policyDirectory } = env;
const tokenFile = env.AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE;
if (
  !["clone", "submit"].includes(action) ||
  (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929") ||
  !/^[\w.-]+\/[\w.-]+$/.test(projectPath ?? "") ||
  !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(identifier) ||
  ![tokenFile, policyDirectory].every((path) => typeof path === "string" && isAbsolute(path))
)
  throw new Error("Invalid workspace hook configuration");

const remote = `${instance.origin}/${projectPath}.git`;
const branch = "lab-" + identifier.toLowerCase();
const header =
  "http.extraHeader=Authorization: Basic " +
  Buffer.from("oauth2:" + readFileSync(tokenFile, "utf8").trim()).toString("base64");
const git = (args, options = {}) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
const authenticated = (args) => git(["-c", header, ...args]);

if (action === "clone") {
  authenticated(["clone", "--quiet", "--origin", "origin", remote, "."]);
  git(["config", "user.name", "AXIOM Symphony"]);
  git(["config", "user.email", "symphony@axiom.invalid"]);
  console.log(JSON.stringify({ cloned: true, identifier }));
  process.exit(0);
}

const policy = loadPolicy(join(policyDirectory, identifier + ".json"));
authenticated(["fetch", "--quiet", "origin", policy.target, branch]);
const base = git(["rev-parse", `origin/${policy.target}`]).trim();
// Stage only the files the verification policy allows the candidate to change.
git(["reset", "--quiet", "--soft", base]);
git(["reset", "--quiet"]);
git(["add", "--", ...policy.paths]);
const staged = git(["diff", "--cached", "--name-only"]).trim();
if (!staged) {
  console.log(JSON.stringify({ submitted: false, identifier, reason: "no allowed changes" }));
  process.exit(0);
}
const previous = git(["rev-parse", `origin/${branch}`]).trim();
const stagedTree = git(["write-tree"]).trim();
if (
  previous !== base &&
  git(["rev-parse", `${previous}^`]).trim() === base &&
  git(["rev-parse", `${previous}^{tree}`]).trim() === stagedTree
) {
  // The branch already holds this exact candidate; a new SHA would only re-trigger verification.
  git(["reset", "--quiet", "--soft", previous]);
  console.log(
    JSON.stringify({ submitted: false, identifier, reason: "unchanged", head: previous }),
  );
  process.exit(0);
}
git(["commit", "--quiet", "--no-verify", "-m", `${identifier}: autonomous candidate`]);
const head = git(["rev-parse", "HEAD"]).trim();
if (git(["rev-parse", "HEAD^"]).trim() !== base)
  throw new Error("Candidate is not a child of main");
authenticated([
  "push",
  "--quiet",
  `--force-with-lease=${branch}:${previous}`,
  "origin",
  `HEAD:refs/heads/${branch}`,
]);
console.log(
  JSON.stringify({ submitted: true, identifier, branch, base, head, files: staged.split("\n") }),
);
