import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGate,
  isSha,
  requireLab,
  requireMergeSettings,
} from "../gitlab-trust-boundary/gate.mjs";

const input = JSON.parse(readFileSync(0, "utf8"));
const instance = "http://127.0.0.1:8929";
async function api(path, { method = "GET", body, token = input.token } = {}) {
  const response = await fetch(`${instance}/api/v4${path}`, {
    method,
    headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
    ...(method === "GET" || body == null ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok)
    throw Object.assign(new Error(`GitLab ${method} ${path} HTTP ${response.status}`), {
      status: response.status,
    });
  return response.status === 204 ? null : response.json();
}

if (input.action === "api") {
  console.log(JSON.stringify(await api(input.path, input)));
} else if (input.action === "revise") {
  console.log(JSON.stringify(await revise()));
} else {
  const { projectId, iid, attempt, report } = input;
  const request = (route, options) => api(`/projects/${projectId}${route}`, options);
  const project = await request("");
  requireLab(project, projectId);
  requireMergeSettings(
    project,
    await request("/protected_branches"),
    (await api("/metadata")).version,
  );
  const gate = createGate(projectId, request, {
    policy: "duration-cli-v2",
    path: "app.c",
    maxBytes: 16384,
    check(bytes) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== report.sourceSha256 || report.policy !== "duration-cli-v2")
        return "report-mismatch";
      return report.verification;
    },
  });
  const evidence = await gate.verify(iid);
  const taskId = "lab:LAB-1";
  const requirement = {
    kind: "requirement",
    instance,
    projectId,
    mrIid: iid,
    target: "main",
    policyVersion: evidence.policy,
    taskId,
    generation: 1,
  };
  const verificationId = `verify-${iid}-${attempt}`;
  const receipt = {
    ...requirement,
    kind: undefined,
    head: evidence.head,
    base: evidence.base,
    verificationId,
    attempt,
    verification: evidence.verification === "passed" ? "passed" : "failed",
  };
  function publish(name, value) {
    const path = join("/inbox", name + ".json");
    const temporary = path + ".tmp";
    writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o640 });
    renameSync(temporary, path);
  }
  if (attempt === 1) publish("requirement", requirement);
  publish(verificationId, receipt);
  const landing = await gate.merge(evidence, () => {
    const intentId = `intent-${iid}-${attempt}`;
    publish(intentId, { ...receipt, intentId });
  });
  console.log(JSON.stringify({ evidence, landing }));
}

async function revise() {
  const { projectId, base, previousHead, content } = input;
  if (!isSha(base) || !isSha(previousHead) || typeof content !== "string")
    throw new Error("Invalid revision request");
  const project = await api(`/projects/${projectId}`);
  requireLab(project, projectId);
  const remote = new URL(project.http_url_to_repo);
  if (
    remote.origin !== instance ||
    remote.username ||
    remote.password ||
    remote.search ||
    remote.hash
  ) {
    throw new Error("Unexpected GitLab clone URL");
  }
  const directory = mkdtempSync(join(tmpdir(), "loop-revision-"));
  try {
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${input.token}`).toString("base64")}`,
    };
    const git = (args, data) =>
      execFileSync(
        "git",
        [
          "-c",
          "http.followRedirects=false",
          "-c",
          "user.name=Loop author",
          "-c",
          "user.email=loop@example.invalid",
          ...args,
        ],
        {
          cwd: directory,
          env,
          input: data,
          encoding: "utf8",
          timeout: 15000,
          stdio: ["pipe", "pipe", "pipe"],
        },
      ).trim();
    git(["init", "--bare", "--quiet", "--template="]);
    git(["fetch", "--no-tags", remote.href, "refs/heads/main"]);
    if (git(["rev-parse", "FETCH_HEAD"]) !== base)
      throw new Error("Target advanced before retry submission");
    git(["read-tree", base]);
    const blob = git(["hash-object", "-w", "--stdin"], content);
    git(["update-index", "--cacheinfo", `100644,${blob},app.c`]);
    const head = git([
      "commit-tree",
      git(["write-tree"]),
      "-p",
      base,
      "-m",
      "Duration CLI candidate 2",
    ]);
    const branch = "refs/heads/lab-duration";
    git(["push", `--force-with-lease=${branch}:${previousHead}`, remote.href, `${head}:${branch}`]);
    return { id: head };
  } catch (error) {
    throw new Error(
      error.status == null
        ? "GitLab source branch update failed"
        : `GitLab source branch update exited ${error.status}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
