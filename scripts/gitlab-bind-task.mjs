import { readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

import { publishReceipt } from "./verification/inbox.mjs";
import { loadPolicy } from "./verification/policy.mjs";
import { gitLabEnvFor, readBindingFile } from "../watcher/src/config/gitlab-binding.ts";

// Binds a Linear ticket to its GitLab merge request before the first implementation launch.
// Run by the trusted Symphony `after_create` hook in the ticket workspace (the directory name is the
// Linear identifier). Requires a verifier-owned policy for the ticket; without one the ticket is
// not eligible for autonomous merge and the hook fails.
// The instance (AXIOM_SERVICE, set per Symphony child) decides the GitLab project and tokens.
const env = gitLabEnvFor(process.env, process.env.AXIOM_SERVICE ?? "", readBindingFile);
const identifier = basename(process.cwd());
const instance = new URL(env.AXIOM_GITLAB_INSTANCE ?? "");
const projectId = Number(env.AXIOM_GITLAB_PROJECT_ID);
const { AXIOM_GITLAB_GATE_TOKEN_FILE: tokenFile, AXIOM_POLICY_DIR: policyDirectory } = env;
const { AXIOM_GITLAB_INBOX: inbox, AXIOM_SERVICE: service } = env;
if (
  (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929") ||
  instance.href !== instance.origin + "/" ||
  !Number.isSafeInteger(projectId) ||
  projectId < 1 ||
  !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(identifier) ||
  !/^[\w-]+$/.test(service ?? "") ||
  ![tokenFile, policyDirectory, inbox].every((path) => typeof path === "string" && isAbsolute(path))
)
  throw new Error("Invalid GitLab binding configuration or workspace");

const policy = loadPolicy(join(policyDirectory, identifier + ".json"));
const token = readFileSync(tokenFile, "utf8").trim();
const branch = "lab-" + identifier.toLowerCase();

async function api(path, { method = "GET", body } = {}) {
  const response = await fetch(`${instance.origin}/api/v4/projects/${projectId}${path}`, {
    method,
    headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 404 && method === "GET") return undefined;
  if (!response.ok)
    throw Object.assign(new Error("GitLab API request failed"), { status: response.status });
  return response.json();
}

if (!(await api(`/repository/branches/${encodeURIComponent(branch)}`)))
  await api(`/repository/branches?branch=${encodeURIComponent(branch)}&ref=${policy.target}`, {
    method: "POST",
  });
const open = await api(
  `/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}&target_branch=${policy.target}`,
);
if (open.length > 1) throw new Error("More than one open merge request for the ticket branch");
const mr =
  open[0] ??
  (await api("/merge_requests", {
    method: "POST",
    body: {
      source_branch: branch,
      target_branch: policy.target,
      title: `${identifier}: autonomous candidate`,
      description: `Linear ${identifier}. Verified by AXIOM policy \`${policy.id}\` before merge.`,
      remove_source_branch: false,
      squash: false,
    },
  }));
if (mr.draft || mr.source_project_id !== projectId || mr.target_project_id !== projectId)
  throw new Error("Unexpected merge request for the ticket branch");

// Same field order as the Evidence Gate so a later identical publication stays idempotent.
const requirement = {
  kind: "requirement",
  instance: instance.origin,
  projectId,
  mrIid: mr.iid,
  target: policy.target,
  policyVersion: policy.id,
  taskId: `${service}:${identifier}`,
  generation: 1,
};
publishReceipt(inbox, `${projectId}-${mr.iid}-requirement`, requirement);
console.log(JSON.stringify({ bound: true, identifier, branch, mrIid: mr.iid, policy: policy.id }));
