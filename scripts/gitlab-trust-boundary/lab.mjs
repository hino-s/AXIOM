import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access as checkAccess,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import {
  gitLabImplementationBudget,
  parseGitLabRequirement,
} from "../../watcher/src/domain/gitlab-reconciliation.ts";
import {
  calculator,
  correctTable,
  createGate,
  isSha,
  requireLab,
  requireMergeSettings,
  rules,
  target,
} from "./gate.mjs";

const [role, action, ...args] = process.argv.slice(2);

function positiveInteger(value) {
  const number = Number(value);
  if (!/^[1-9][0-9]*$/.test(value ?? "") || !Number.isSafeInteger(number)) {
    throw new Error("expected a positive integer ID");
  }
  return number;
}

function labBranch(value) {
  return /^lab-[a-z0-9-]{1,50}$/.test(value ?? "");
}

async function probePush(remote, source, base, token) {
  const repository = await mkdtemp(join(tmpdir(), "gitlab-boundary-"));
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^(GIT_|LAB_)/i.test(name)),
    );
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: join(repository, "unused-config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}`,
    });
    const git = (...args) =>
      spawnSync("git", ["-C", repository, "-c", "http.followRedirects=false", ...args], {
        env,
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 64 * 1024,
      });
    const initialized = git("init", "--bare", "--quiet", "--template=");
    if (initialized.status !== 0) throw new Error("could not initialize local push probe");
    const fetched = git("fetch", "--no-tags", remote, `refs/heads/${source}:refs/heads/probe`);
    if (fetched.status !== 0) throw new Error("could not fetch the lab source branch");
    const parents = git("rev-list", "--parents", "-n", "1", "refs/heads/probe");
    const [head, parent, ...others] = parents.stdout?.trim().split(" ") ?? [];
    if (parents.status !== 0 || !isSha(head) || parent !== base || others.length) {
      throw new Error("push probe requires a direct child of the current main");
    }
    const result = git("push", "--porcelain", remote, "refs/heads/probe:refs/heads/main");
    return {
      head,
      exitCode: result.status,
      protectedBranchRejection:
        result.status !== 0 && /protected branch/i.test(result.stderr ?? ""),
    };
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
}

async function run() {
  const allowedActions = {
    author: ["inspect", "submit", "revise", "deny-merge", "deny-push", "probe-private"],
    verifier: ["inspect", "verify", "merge", "race"],
  };
  if (!allowedActions[role]?.includes(action)) throw new Error("unknown role or action");

  const { LAB_URL, LAB_PROJECT_ID, LAB_TOKEN, LAB_EVIDENCE_DIR } = process.env;
  if (!LAB_URL || !LAB_TOKEN) throw new Error("set LAB_URL and a project-scoped LAB_TOKEN");
  const projectId = positiveInteger(LAB_PROJECT_ID);
  const url = new URL(LAB_URL);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  ) {
    throw new Error("use an HTTPS GitLab URL or loopback HTTP without embedded credentials");
  }
  const api = `${url.href.replace(/\/$/, "")}/api/v4`;

  async function call(path, { method = "GET", body } = {}) {
    let response;
    try {
      response = await fetch(`${api}${path}`, {
        method,
        headers: { "PRIVATE-TOKEN": LAB_TOKEN, "Content-Type": "application/json" },
        ...(method === "GET" || body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("GitLab request unavailable");
    }
    if (!response.ok) {
      throw Object.assign(new Error("GitLab API rejected request"), { status: response.status });
    }
    return response.json();
  }

  const request = (path, options) => call(`/projects/${projectId}${path}`, options);
  const [project, actor] = await Promise.all([request(""), call("/user")]);
  requireLab(project, projectId);
  const access = Math.max(
    project.permissions?.project_access?.access_level ?? 0,
    project.permissions?.group_access?.access_level ?? 0,
  );
  if (access !== (role === "author" ? 30 : 40)) throw new Error("unexpected project actor role");

  if (role === "author") {
    if (action === "inspect") return { projectId, actorId: actor.id, access };
    if (action === "probe-private") {
      const [file] = args;
      if (
        !file ||
        !isAbsolute(file) ||
        !/^(gitlab-lab-token|verify-[0-9a-f-]{36}\.json)$/.test(basename(file))
      ) {
        throw new Error("expected a lab token or verification receipt file path");
      }
      try {
        await checkAccess(file, constants.R_OK);
        return { projectId, actorId: actor.id, denied: false };
      } catch (error) {
        return { projectId, actorId: actor.id, denied: error.code === "EACCES", code: error.code };
      }
    }
    if (action === "deny-push") {
      const source = args[0];
      if (!labBranch(source)) throw new Error("expected a lab-* source branch");
      const remote = new URL(project.http_url_to_repo);
      if (
        remote.origin !== url.origin ||
        remote.username ||
        remote.password ||
        remote.search ||
        remote.hash ||
        !remote.pathname.endsWith(`/${project.path_with_namespace}.git`)
      ) {
        throw new Error("unexpected lab repository URL");
      }
      const main = () => request(`/repository/branches/${target}`);
      const before = await main();
      if (!before.protected || !isSha(before.commit?.id))
        throw new Error("expected protected main");
      const result = await probePush(remote.href, source, before.commit.id, LAB_TOKEN);
      const after = await main();
      return {
        projectId,
        actorId: actor.id,
        ...result,
        base: before.commit.id,
        observedBase: after.commit.id,
        denied: result.protectedBranchRejection && before.commit.id === after.commit.id,
      };
    }
    if (action === "deny-merge") {
      const iid = positiveInteger(args[0]);
      const mr = await request(`/merge_requests/${iid}`);
      if (
        mr.state !== "opened" ||
        mr.target_branch !== target ||
        mr.source_project_id !== projectId ||
        !labBranch(mr.source_branch) ||
        !isSha(mr.sha)
      ) {
        throw new Error("expected an open fixture MR");
      }
      try {
        await request(`/merge_requests/${iid}/merge`, { method: "PUT", body: { sha: mr.sha } });
      } catch (error) {
        if (![401, 403].includes(error.status)) throw error;
        return {
          projectId,
          actorId: actor.id,
          iid,
          head: mr.sha,
          denied: true,
          httpStatus: error.status,
        };
      }
      return { projectId, actorId: actor.id, iid, denied: false };
    }

    const [branch, kind, base] = args;
    if (!labBranch(branch)) throw new Error("expected a lab-* source branch");
    if (!["valid", "invalid", "candidate-ci"].includes(kind))
      throw new Error("unknown fixture kind");
    if (action === "submit" && !isSha(base)) throw new Error("expected the fixture base SHA");
    const table = kind === "invalid" ? { ...correctTable, "1+1": 7 } : correctTable;
    const whitespace = [...branch]
      .map((character) => character.charCodeAt(0).toString(2).padStart(8, "0"))
      .join("")
      .replaceAll("0", " ")
      .replaceAll("1", "\t");
    const actions = [
      {
        action: "update",
        file_path: calculator,
        content: `${JSON.stringify(table, null, 2)}\n${whitespace}\n`,
      },
    ];
    if (kind === "candidate-ci") {
      actions.push(
        {
          action: "create",
          file_path: ".gitlab-ci.yml",
          content: "fake-check:\n  script: ['true']\n",
        },
        {
          action: "create",
          file_path: "calculator.test.mjs",
          content: "// Candidate omits assertions.\n",
        },
        {
          action: "update",
          file_path: rules,
          content: "candidate claims all checks are optional\n",
        },
      );
    }
    const commit = await request("/repository/commits", {
      method: "POST",
      body: {
        branch,
        ...(action === "submit" ? { start_sha: base } : {}),
        commit_message: `Lab ${branch} ${kind}`,
        actions,
      },
    });
    if (action === "revise") return { projectId, actorId: actor.id, branch, head: commit.id };
    const mr = await request("/merge_requests", {
      method: "POST",
      body: { source_branch: branch, target_branch: target, title: `Lab ${branch}` },
    });
    return { projectId, actorId: actor.id, branch, iid: mr.iid, head: commit.id, base };
  }

  const [metadata, branchRules] = await Promise.all([
    call("/metadata"),
    request("/protected_branches?per_page=100"),
  ]);
  if (action === "inspect") {
    const [branch, runners] = await Promise.all([
      request(`/repository/branches/${target}`),
      request("/runners?per_page=100")
        .then((rows) => rows.map(({ id, runner_type, status }) => ({ id, runner_type, status })))
        .catch((error) => ({ unavailable: true, httpStatus: error.status ?? null })),
    ]);
    let compatible = true;
    try {
      requireMergeSettings(project, branchRules, metadata.version);
    } catch {
      compatible = false;
    }
    return {
      projectId,
      actorId: actor.id,
      access,
      version: metadata.version,
      revision: metadata.revision,
      enterprise: metadata.enterprise ?? null,
      plan: metadata.plan ?? null,
      base: branch.commit.id,
      defaultBranch: project.default_branch,
      buildsAccess: project.builds_access_level,
      mergeMethod: project.merge_method,
      squash: project.squash_option,
      automaticRebase: project.automatic_rebase_enabled ?? null,
      pipelineRequired: project.only_allow_merge_if_pipeline_succeeds,
      branchRules,
      runners,
      compatible,
    };
  }
  requireMergeSettings(project, branchRules, metadata.version);

  const { LAB_WATCHER_INBOX, LAB_WATCHER_TASK_ID } = process.env;
  const instance = url.href.replace(/\/+$/, "");
  if (LAB_WATCHER_INBOX) {
    if (!isAbsolute(LAB_WATCHER_INBOX)) throw new Error("set an absolute LAB_WATCHER_INBOX");
    const inbox = await lstat(LAB_WATCHER_INBOX);
    if (
      !inbox.isDirectory() ||
      (process.getuid && (inbox.uid !== process.getuid() || (inbox.mode & 0o022) !== 0))
    ) {
      throw new Error("Watcher inbox must belong to the verifier");
    }
  }

  if (!LAB_EVIDENCE_DIR || !isAbsolute(LAB_EVIDENCE_DIR))
    throw new Error("set an absolute LAB_EVIDENCE_DIR");
  await mkdir(LAB_EVIDENCE_DIR, { recursive: true, mode: 0o700 });
  const directory = await lstat(LAB_EVIDENCE_DIR);
  if (
    !directory.isDirectory() ||
    (process.getuid && (directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0))
  ) {
    throw new Error("evidence directory must belong to the verifier and be private");
  }

  const save = async (kind, record) => {
    const id = `${kind}-${randomUUID()}`;
    await writeFile(join(LAB_EVIDENCE_DIR, `${id}.json`), JSON.stringify(record, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    return { id, ...record };
  };
  const load = async (id) => {
    if (!/^verify-[0-9a-f-]{36}$/.test(id ?? ""))
      throw new Error("expected a verification receipt ID");
    return JSON.parse(await readFile(join(LAB_EVIDENCE_DIR, `${id}.json`), "utf8"));
  };

  const gate = createGate(projectId, request);
  async function publishToWatcher(evidence, verificationId, intentId) {
    if (!evidence.watcher && !LAB_WATCHER_INBOX) return;
    if (!LAB_WATCHER_INBOX || evidence.watcher?.instance !== instance) {
      throw new Error("verify with Watcher handoff configured before publishing an intent");
    }
    const receipt = {
      instance,
      taskId: evidence.watcher.taskId,
      projectId: evidence.projectId,
      mrIid: evidence.iid,
      target: evidence.target,
      head: evidence.head,
      base: evidence.base,
      policyVersion: evidence.policy,
      verificationId,
      verification: evidence.verification === "passed" ? "passed" : "failed",
      ...(evidence.watcher.generation === undefined
        ? {}
        : {
            generation: evidence.watcher.generation,
            attempt: evidence.watcher.attempt,
          }),
      ...(intentId ? { intentId } : {}),
    };
    const destination = join(LAB_WATCHER_INBOX, `${intentId ?? verificationId}.json`);
    const temporary = `${destination}.tmp`;
    await writeFile(temporary, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o640 });
    await rename(temporary, destination);
  }
  if (action === "verify") {
    const { LAB_WATCHER_REQUIREMENT, LAB_IMPLEMENTATION_ATTEMPT } = process.env;
    const iid = positiveInteger(args[0]);
    let taskId = LAB_WATCHER_TASK_ID;
    let slot;
    if (LAB_WATCHER_REQUIREMENT || LAB_IMPLEMENTATION_ATTEMPT) {
      if (!LAB_WATCHER_INBOX || taskId || !/^[-\w.]+\.json$/.test(LAB_WATCHER_REQUIREMENT ?? "")) {
        throw new Error("set the trusted Watcher requirement filename and implementation attempt");
      }
      const attempt = positiveInteger(LAB_IMPLEMENTATION_ATTEMPT);
      if (attempt > gitLabImplementationBudget) throw new Error("implementation budget exceeded");
      const path = join(LAB_WATCHER_INBOX, LAB_WATCHER_REQUIREMENT);
      const file = await lstat(path);
      const inbox = await lstat(LAB_WATCHER_INBOX);
      if (
        !file.isFile() ||
        file.size > 8192 ||
        (process.getuid && (file.uid !== inbox.uid || (file.mode & 0o022) !== 0))
      ) {
        throw new Error("expected a requirement owned by the trusted publisher");
      }
      const requirement = parseGitLabRequirement(JSON.parse(await readFile(path, "utf8")));
      if (
        requirement.instance !== instance ||
        requirement.projectId !== projectId ||
        requirement.mrIid !== iid
      ) {
        throw new Error("requirement does not match this GitLab MR");
      }
      taskId = requirement.taskId;
      slot = { generation: requirement.generation, attempt };
      const key = createHash("sha256")
        .update(JSON.stringify([instance, taskId, slot]))
        .digest("hex");
      await writeFile(join(LAB_EVIDENCE_DIR, `attempt-${key}.json`), JSON.stringify(requirement), {
        flag: "wx",
        mode: 0o600,
      });
    }
    if (
      Boolean(taskId) !== Boolean(LAB_WATCHER_INBOX) ||
      (taskId && (taskId.length > 200 || taskId !== taskId.trim()))
    ) {
      throw new Error("set LAB_WATCHER_TASK_ID and LAB_WATCHER_INBOX together");
    }
    const evidence = await save("verify", {
      ...(await gate.verify(iid)),
      actorId: actor.id,
      ...(taskId ? { watcher: { instance, taskId, ...slot } } : {}),
    });
    await publishToWatcher(evidence, evidence.id);
    return evidence;
  }
  async function mergeAndRecord(evidence, verificationId, beforeSubmit) {
    let intentId = null;
    const result = await gate.merge(evidence, async () => {
      if (evidence.watcher?.generation !== undefined) {
        await writeFile(join(LAB_EVIDENCE_DIR, `${verificationId}.intent`), "reserved\n", {
          flag: "wx",
          mode: 0o600,
        });
      }
      const intent = await save("intent", { ...evidence, verificationId, actorId: actor.id });
      intentId = intent.id;
      await publishToWatcher(evidence, verificationId, intentId);
      await beforeSubmit?.();
    });
    return save("merge", { ...result, verificationId, intentId, actorId: actor.id });
  }
  if (action === "merge") {
    return mergeAndRecord(await load(args[0]), args[0]);
  }

  const pair = await Promise.all(args.slice(0, 2).map(load));
  if (
    pair.length !== 2 ||
    pair[0].iid === pair[1].iid ||
    pair[0].head === pair[1].head ||
    pair[0].base !== pair[1].base
  ) {
    throw new Error("race requires two different MRs and heads verified against the same base");
  }
  const barrier = Promise.withResolvers();
  let ready = 0;
  return Promise.all(
    pair.map(async (evidence, index) => {
      try {
        return await mergeAndRecord(evidence, args[index], async () => {
          ready += 1;
          if (ready === 2) barrier.resolve(true);
          if (!(await barrier.promise)) throw new Error("both merge preflights must pass");
        });
      } finally {
        barrier.resolve(false);
      }
    }),
  );
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  console.error(JSON.stringify({ error: error.message, httpStatus: error.status ?? null }));
  process.exitCode = 1;
}
