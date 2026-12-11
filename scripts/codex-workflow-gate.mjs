import { createHash, randomUUID } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import {
  createGate,
  isSha,
  requireLab,
  requireMergeSettings,
} from "./gitlab-trust-boundary/gate.mjs";

const input = JSON.parse(readFileSync(0, "utf8"));
const { projectId, iid, token, base, report, inbox } = input;
const { taskId, generation, attempt } = input.binding ?? {
  taskId: "lab:LAB-1",
  generation: 1,
  attempt: 1,
};
const instance = new URL(input.instance);
if (
  (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929") ||
  instance.href !== instance.origin + "/" ||
  !Number.isSafeInteger(projectId) ||
  projectId < 1 ||
  !Number.isSafeInteger(iid) ||
  iid < 1 ||
  typeof taskId !== "string" ||
  !/^[\w-]+:[A-Z][A-Z0-9]*-[0-9]+$/.test(taskId) ||
  !Number.isSafeInteger(generation) ||
  generation < 1 ||
  (attempt !== 1 && attempt !== 2) ||
  (input.binding &&
    (typeof input.binding.watcherDb !== "string" || !isAbsolute(input.binding.watcherDb))) ||
  typeof token !== "string" ||
  !token ||
  !isSha(base) ||
  !isSha(report?.sha) ||
  typeof inbox !== "string" ||
  !inbox
)
  throw new Error("Invalid isolated GitLab gate input");

async function api(path, { method = "GET", body } = {}) {
  const response = await fetch(instance.origin + "/api/v4" + path, {
    method,
    headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    ...(body == null ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok)
    throw Object.assign(new Error("GitLab API request failed"), { status: response.status });
  return response.json();
}

const request = (route, options) => api(`/projects/${projectId}${route}`, options);
const project = await request("");
requireLab(project, projectId);
requireMergeSettings(
  project,
  await request("/protected_branches"),
  (await api("/metadata")).version,
);

const policy = "codex-workflow-v1";
const paths = ["watcher/src/symphonies/workflow.ts", "watcher/src/symphonies/workflow.test.ts"];
const gate = createGate(projectId, request, {
  policy,
  paths,
  preservedPaths: [".gitignore", "package.json"],
  maxBytes: 16384,
  check(files, refs) {
    if (refs.head !== report.sha || refs.base !== base || report.policy !== policy) {
      return "report-mismatch";
    }
    const matched = paths.every(
      (path) => createHash("sha256").update(files[path]).digest("hex") === report.blobs?.[path],
    );
    if (!matched) return "report-mismatch";
    return report.candidateTestsPassed === true &&
      Array.isArray(report.protectedAcceptance) &&
      report.protectedAcceptance.length === 2 &&
      report.protectedAcceptance.every((pass) => pass === true)
      ? "passed"
      : "behavior-mismatch";
  },
});

function publish(name, value) {
  const file = join(inbox, name + ".json");
  const temporary = file + "." + randomUUID() + ".tmp";
  const contents = JSON.stringify(value) + "\n";
  writeFileSync(temporary, contents, { flag: "wx", mode: 0o640 });
  try {
    linkSync(temporary, file);
  } catch (error) {
    if (error.code !== "EEXIST" || readFileSync(file, "utf8") !== contents) {
      throw new Error("The trusted inbox already contains a conflicting receipt");
    }
  } finally {
    unlinkSync(temporary);
  }
}

const requirement = {
  kind: "requirement",
  instance: instance.origin,
  projectId,
  mrIid: iid,
  target: "main",
  policyVersion: policy,
  taskId,
  generation,
};
async function requireCurrentLaunch() {
  if (!input.binding) return;
  const { createDatabase } = await import("../watcher/src/persistence/database.ts");
  const { gitLabLaunchIsCurrent } = await import("../watcher/src/persistence/gitlab-journal.ts");
  const database = createDatabase(input.binding.watcherDb, { readonly: true });
  try {
    if (!gitLabLaunchIsCurrent(database.db, requirement, attempt))
      throw new Error("No current trusted Symphony launch for this candidate");
  } finally {
    database.close();
  }
}

await requireCurrentLaunch();
const evidence = await gate.verify(iid);
const verificationId = `verify-${iid}-${attempt}`;
const receipt = {
  ...requirement,
  kind: undefined,
  head: evidence.head,
  base: evidence.base,
  verificationId,
  attempt,
  verification: evidence.verification === "passed" ? "passed" : "failed",
  ...(evidence.verification === "behavior-mismatch" &&
    report.failure && { failure: report.failure }),
};
const prefix = input.binding ? `${projectId}-${iid}-` : "";
publish(prefix + "requirement", requirement);
// An indeterminate or out-of-scope result cannot consume the trusted retry slot.
if (input.binding && !["passed", "behavior-mismatch"].includes(evidence.verification)) {
  console.log(JSON.stringify({ evidence }));
  process.exit(1);
}
publish(prefix + verificationId, receipt);
const staleProbe = input.binding
  ? undefined
  : await gate.merge({ ...evidence, head: evidence.base });
const landing = await gate.merge(evidence, async () => {
  await requireCurrentLaunch();
  const intentId = `intent-${iid}-${attempt}`;
  publish(prefix + intentId, { ...receipt, intentId });
});
console.log(JSON.stringify({ evidence, staleHeadProbe: staleProbe?.publication, landing }));
if (landing.publication !== "confirmed") process.exitCode = 1;
