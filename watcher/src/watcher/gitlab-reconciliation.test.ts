import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  gitLabAttemptEvent,
  gitLabIntentEvent,
  gitLabObservationEvent,
  gitLabRecoveryAttemptEvent,
  gitLabLinearMirroredEvent,
  gitLabResolutionEvent,
  gitLabRetryReservedEvent,
  gitLabRetryDispatchedEvent,
  gitLabVerificationEvent,
  parseGitLabRequirement,
  parseGitLabReceipt,
  conflictEvent,
  gitLabLaunchReservedEvent,
  type GitLabReceipt,
} from "../domain/gitlab-reconciliation.ts";
import { createDatabase } from "../persistence/database.ts";
import { gitLabLaunchIsCurrent, reserveGitLabLaunch } from "../persistence/gitlab-journal.ts";
import { deriveGitLabTaskState } from "../domain/gitlab-task-state.ts";
import { WatcherStore } from "../persistence/store.ts";
import { createGitLabReconciliation, createProjectObserver } from "./gitlab-reconciliation.ts";
import { createGitLabLinearMirror } from "./gitlab-linear-mirror.ts";
import { createPendingStatusHookEvent, deliverPendingStatusHooks } from "./status-hooks.ts";
import { linearTeams } from "./runner.test-support.ts";

const instance = "https://gitlab.example.test";
const first = "service-a:ENG-1";
const second = "service-a:ENG-2";
const base = "a".repeat(40);
const head = "b".repeat(40);
const next = "c".repeat(40);
const newerBase = "d".repeat(40);

function requirement(taskId: string, generation: number, mrIid: number) {
  return {
    kind: "requirement",
    instance,
    projectId: 1,
    mrIid,
    target: "main",
    policyVersion: "calculator-fast-forward-v1",
    taskId,
    generation,
  };
}

function receipt(fields: Partial<GitLabReceipt> = {}) {
  return {
    instance,
    projectId: 1,
    mrIid: 1,
    target: "main",
    head,
    base,
    policyVersion: "calculator-fast-forward-v1",
    taskId: first,
    verificationId: "verify-1",
    intentId: "intent-1",
    verification: "passed",
    ...fields,
  };
}

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "watcher-gitlab-"));
  const inbox = join(directory, "inbox");
  const path = join(directory, "watcher.db");
  await mkdir(inbox);
  let database = createDatabase(path);
  let store = new WatcherStore(database.db);
  context.after(async () => {
    database.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.syncDefinitions(
    [{ name: "service-a", url: "https://watcher.test/state", linearTeam: "workspace-a-eng" }],
    linearTeams(),
  );
  store.replaceSnapshots({
    "service-a": {
      running: ["ENG-1", "ENG-2"].map((issue_identifier) => ({ issue_identifier, state: "Todo" })),
      retrying: [],
      blocked: [],
    },
  });

  function mr(iid: number, status: "opened" | "merged", sha = head, mergeSha = sha) {
    return {
      iid,
      state: status,
      sha,
      merge_commit_sha: status === "merged" ? mergeSha : null,
      source_project_id: 1,
      target_project_id: 1,
      target_branch: "main",
    };
  }
  const requests: Array<{ method?: string; path: string }> = [];
  const failures = new Set<number>();
  const mrs = new Map([
    [1, mr(1, "opened")],
    [2, mr(2, "merged", next)],
  ]);
  const parents = new Map([
    [head, [base]],
    [next, [head]],
  ]);
  let targetHead = base;
  let ancestor = head;
  const settings = {
    id: 1,
    merge_method: "ff",
    squash_option: "never",
    automatic_rebase_enabled: false,
  };
  const messages: string[] = [];
  let now = Date.now();
  const request: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    const path = url.pathname;
    requests.push({ method: options?.method, path });
    if (path === "/api/v4/projects/1") return Response.json(settings);
    const iid = /merge_requests\/(\d+)$/.exec(path)?.[1];
    if (iid)
      return failures.has(Number(iid))
        ? new Response(null, { status: 503 })
        : Response.json(mrs.get(Number(iid)));
    if (path.endsWith("/branches/main"))
      return Response.json({ name: "main", protected: true, commit: { id: targetHead } });
    if (path.endsWith("/merge_base")) return Response.json({ id: ancestor });
    const sha = path.split("/").at(-1)!;
    return Response.json({ id: sha, parent_ids: parents.get(sha) });
  };
  const worker = () =>
    createGitLabReconciliation(
      store,
      {
        WATCHER_GITLAB_INSTANCE: instance,
        WATCHER_GITLAB_INBOX: inbox,
        WATCHER_GITLAB_READ_TOKEN: "read-token",
      },
      request,
      (message) => messages.push(message),
      () => new Date(now),
    )!;
  let run = worker();
  return {
    get store() {
      return store;
    },
    db: database.db,
    path,
    directory,
    requests,
    failures,
    mr,
    mrs,
    parents,
    settings,
    messages,
    advance(minutes: number) {
      now += minutes * 60_000;
    },
    state(taskId = first) {
      return deriveGitLabTaskState(store.getGitLabTaskEvents(taskId));
    },
    target(sha: string) {
      targetHead = sha;
    },
    ancestry(sha: string) {
      ancestor = sha;
    },
    publish: (name: string, input: unknown) =>
      writeFile(join(inbox, `${name}.json`), JSON.stringify(input)),
    changeMode: (name: string, mode: number) => chmod(join(inbox, `${name}.json`), mode),
    poll: () => run(),
    canVerify(binding: unknown, attempt: number) {
      const observer = createDatabase(path, { readonly: true });
      try {
        return gitLabLaunchIsCurrent(observer.db, parseGitLabRequirement(binding), attempt);
      } finally {
        observer.close();
      }
    },
    async launch(identifier = "ENG-1") {
      const workspace = join(directory, identifier);
      await mkdir(workspace, { recursive: true });
      const script = fileURLToPath(
        new URL("../../scripts/reserve-gitlab-launch.ts", import.meta.url),
      );
      return new Promise<number | null>((resolve, reject) => {
        // Model the BEAM ancestor that the reservation script identifies via /proc.
        const child = spawn(
          "bash",
          [
            "-c",
            'printf beam.smp > /proc/self/comm && "$@"\nexit $?',
            "hook",
            process.execPath,
            script,
            path,
            "service-a",
          ],
          {
            cwd: workspace,
            env: { ...process.env, SYMPHONY_RUN_ID: randomBytes(16).toString("hex") },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("exit", resolve);
      });
    },
    restart() {
      database.close();
      database = createDatabase(path);
      store = new WatcherStore(database.db);
      run = worker();
    },
    observations(task = first) {
      return store
        .getLatestEventsByType(task, gitLabObservationEvent, 20)
        .map((event) => JSON.parse(event.body!));
    },
  };
}

test("restores an open intent and confirms a historical merge after main advances", async (context) => {
  const lab = await fixture(context);
  await lab.publish("verify", receipt({ intentId: undefined }));
  await lab.poll();
  assert.equal(lab.requests.length, 0);
  await lab.publish("intent", receipt());
  await lab.poll();
  assert.equal(lab.observations()[0].reason, "open");
  assert.equal(lab.store.countEvents(first, gitLabResolutionEvent), 0);

  lab.restart();
  lab.target(next);
  lab.mrs.set(1, lab.mr(1, "merged", next, head));
  await lab.poll();
  assert.deepEqual(
    lab.observations().map(({ state, attempt }) => [state, attempt]),
    [
      ["confirmed", 2],
      ["unconfirmed", 1],
    ],
  );
  assert.equal(lab.observations()[0].mergedHead, head);
  assert.equal(lab.observations()[0].targetHead, next);
  assert.equal(lab.store.getTask(first)?.status, "Todo");
  assert.ok(lab.requests.every(({ method }) => method === "GET"));
});

test("a late merge recovers after exhaustion without resetting either budget", async (context) => {
  const lab = await fixture(context);
  lab.failures.add(1);
  await lab.publish("requirement", requirement(first, 1, 1));
  await lab.publish("intent", receipt({ generation: 1, attempt: 1 }));
  for (let i = 0; i < 4; i++) await lab.poll();
  assert.equal(lab.state()?.state, "recovering");
  lab.restart();
  await lab.publish("duplicate", receipt({ generation: 1, attempt: 1 }));
  lab.advance(4);
  const reads = lab.requests.length;
  await lab.poll();
  assert.equal(lab.requests.length, reads);
  lab.advance(1);
  await lab.poll();
  assert.equal(lab.store.countEvents(first, gitLabRecoveryAttemptEvent), 1);
  lab.failures.delete(1);
  lab.mrs.set(1, lab.mr(1, "merged"));
  lab.target(next);
  lab.restart();
  lab.advance(30);
  await lab.poll();
  assert.equal(lab.state()?.state, "merge-confirmed");
  assert.equal(lab.store.countEvents(first, gitLabAttemptEvent), 3);
  assert.equal(lab.store.countEvents(first, gitLabRecoveryAttemptEvent), 2);
  assert.ok(lab.requests.every(({ method }) => method === "GET"));
});

test("a long outage consumes only three scheduled recovery reads across restarts", async (context) => {
  const lab = await fixture(context);
  lab.failures.add(1);
  await lab.publish("requirement", requirement(first, 1, 1));
  await lab.publish("intent", receipt({ generation: 1, attempt: 1 }));
  for (let i = 0; i < 4; i++) await lab.poll();
  for (const minutes of [5, 30, 120]) {
    lab.restart();
    lab.advance(minutes);
    await lab.poll();
  }
  const reads = lab.requests.length;
  lab.restart();
  lab.advance(60 * 24 * 100);
  await lab.poll();
  assert.equal(lab.state()?.state, "read-budget-exhausted");
  assert.equal(lab.requests.length, reads);
  assert.equal(lab.store.countEvents(first, gitLabRecoveryAttemptEvent), 3);
});

test("a newer explicitly registered generation never inherits a prior merge", async (context) => {
  const lab = await fixture(context);
  lab.target(head);
  lab.mrs.set(1, lab.mr(1, "merged"));
  await lab.publish("initial-requirement", requirement(first, 1, 1));
  await lab.publish("initial-intent", receipt({ generation: 1, attempt: 1 }));
  await lab.poll();
  assert.equal(lab.state()?.state, "merge-confirmed");

  await lab.publish("new-requirement", requirement(first, 2, 2));
  await lab.publish("late-old-requirement", requirement(first, 1, 1));
  await lab.publish("late-old-intent", receipt({ generation: 1, attempt: 1 }));
  await lab.publish("reuse", requirement(second, 1, 1));
  await lab.publish(
    "relabel",
    receipt({ taskId: second, generation: 1, attempt: 1, verificationId: "different-id" }),
  );
  lab.restart();
  await lab.poll();
  assert.equal(lab.state()?.state, "awaiting-verification");
  assert.equal(lab.state()?.requirement.generation, 2);
  assert.equal(lab.state(second), undefined);
  assert.equal(lab.store.countEvents(second, gitLabVerificationEvent), 0);
  await lab.publish("other-mr", requirement(second, 1, 3));
  await lab.publish(
    "relabel-sha",
    receipt({
      taskId: second,
      mrIid: 3,
      generation: 1,
      attempt: 1,
      verificationId: "copy-new-id",
      intentId: "copy-new-intent",
    }),
  );
  await lab.poll();
  assert.equal(lab.state(second)?.state, "awaiting-verification");
  assert.equal(lab.store.countEvents(second, gitLabVerificationEvent), 0);
});

test("intent churn and delivery permutations cannot add implementation attempts", async (context) => {
  const lab = await fixture(context);
  await lab.publish("requirement", requirement(first, 1, 1));
  await lab.publish(
    "attempt-two",
    receipt({
      generation: 1,
      attempt: 2,
      head: next,
      verification: "failed",
      intentId: undefined,
      verificationId: "verify-two",
    }),
  );
  await lab.poll();
  assert.equal(lab.state()?.state, "implementation-budget-exhausted");
  await lab.publish("attempt-one", receipt({ generation: 1, attempt: 1 }));
  await lab.poll();
  await lab.publish(
    "another-intent",
    receipt({ generation: 1, attempt: 1, intentId: "intent-copy" }),
  );
  await lab.publish(
    "new-id-same-slot",
    receipt({ generation: 1, attempt: 1, verificationId: "verify-copy" }),
  );
  await lab.publish("attempt-three", { ...receipt({ generation: 1, attempt: 1 }), attempt: 3 });
  await lab.poll();
  assert.equal(lab.store.countEvents(first, gitLabIntentEvent), 1);
  assert.equal(lab.store.countEvents(first, gitLabVerificationEvent), 2);
  const events = lab.store.getGitLabTaskEvents(first);
  assert.equal(lab.state()?.state, "implementation-budget-exhausted");
  assert.deepEqual(deriveGitLabTaskState(events.toReversed()), lab.state());
});

test("Linear mirror uses local confirmation and recovers a lost update response without a duplicate write", async (context) => {
  const lab = await fixture(context);
  let issueState = { id: "done", type: "completed" };
  let reads = 0;
  let writes = 0;
  const targets = [{ id: "mirrored", name: "GitLab Merged", type: "completed" }];
  const request = async <T>(
    _token: string,
    query: string,
    variables: Record<string, string | number>,
  ): Promise<T> => {
    if (query.includes("mutation")) {
      assert.deepEqual(variables, { id: "issue", stateId: "mirrored" });
      writes++;
      issueState = { id: "mirrored", type: "started" };
      throw new Error("lost response after write");
    }
    reads++;
    return {
      issue: {
        id: "issue",
        identifier: "ENG-1",
        state: issueState,
        team: { id: "isolated", states: { nodes: targets } },
      },
    } as T;
  };
  const mirror = () =>
    createGitLabLinearMirror(
      lab.store,
      {
        WATCHER_GITLAB_INSTANCE: instance,
        WATCHER_GITLAB_LINEAR_MIRROR_TEAM: "isolated",
        WATCHER_GITLAB_LINEAR_MIRROR_TOKEN: "isolated-test",
      },
      request,
      () => {},
    )!;
  await lab.publish("requirement", requirement(first, 1, 1));
  await lab.poll();
  await mirror()();
  assert.equal(reads, 0);
  assert.equal(lab.state()?.state, "awaiting-verification");

  lab.target(head);
  lab.mrs.set(1, lab.mr(1, "merged"));
  await lab.publish("intent", receipt({ generation: 1, attempt: 1 }));
  await lab.poll();
  await mirror()();
  assert.equal(writes, 0);
  issueState = { id: "todo", type: "started" };
  await mirror()();
  assert.equal(writes, 0);
  targets[0].type = "started";
  await mirror()();
  assert.equal(writes, 1);
  assert.equal(lab.store.countEvents(first, gitLabLinearMirroredEvent), 0);
  lab.restart();
  await mirror()();
  await mirror()();
  assert.equal(writes, 1);
  assert.equal(reads, 4);
  assert.equal(lab.store.countEvents(first, gitLabLinearMirroredEvent), 1);
});

test("trusted failure evidence follows the Watcher requeue and authorizes only one further Symphony hook", async (context) => {
  const lab = await fixture(context);
  assert.equal(await lab.launch(), 1);
  await lab.publish("requirement-a", requirement(first, 1, 1));
  await lab.publish("requirement-b", requirement(second, 1, 2));
  await lab.poll();
  assert.equal(lab.canVerify(requirement(first, 1, 1), 1), false);
  assert.deepEqual((await Promise.all([lab.launch(), lab.launch()])).sort(), [0, 1]);
  assert.equal(lab.canVerify(requirement(first, 1, 1), 1), true);
  assert.equal(lab.canVerify(requirement(first, 1, 1), 2), false);
  assert.equal(lab.canVerify(requirement(second, 1, 2), 1), false);
  lab.restart();
  assert.equal(await lab.launch(), 1);
  await lab.publish(
    "failed-1",
    receipt({
      verification: "failed",
      intentId: undefined,
      generation: 1,
      attempt: 1,
      failure: { expected: "team-a", observed: "service", reproduce: "node verify.mjs" },
    }),
  );
  await lab.poll();
  assert.equal(await lab.launch(), 1);
  assert.equal(lab.requests.length, 0);
  assert.equal(lab.canVerify(requirement(first, 1, 1), 1), false);
  let status = "done";
  let deliveries = 0;
  let writes = 0;
  const mirror = () =>
    createGitLabLinearMirror(
      lab.store,
      {
        WATCHER_GITLAB_INSTANCE: instance,
        WATCHER_GITLAB_LINEAR_MIRROR_TEAM: "isolated",
        WATCHER_GITLAB_LINEAR_MIRROR_TOKEN: "fixture-token",
        WATCHER_GITLAB_LINEAR_VERIFY_STATUS: "Verifying",
        WATCHER_GITLAB_LINEAR_RETRY_STATUS: "Rework",
      },
      async <T>(_token: string, query: string, vars: Record<string, string | number>) => {
        if (query.includes("mutation")) {
          assert.deepEqual(vars, { id: "issue", stateId: "rework" });
          assert.equal(lab.store.countEvents(first, gitLabRetryReservedEvent), 1);
          assert.equal(deliveries, 2);
          writes++;
          status = "rework";
          throw new Error("Mutation landed but response was lost");
        }
        return {
          issue: {
            id: "issue",
            identifier: "ENG-1",
            state: { id: status, type: status === "done" ? "completed" : "started" },
            team: {
              id: "isolated",
              states: {
                nodes: [
                  { id: "waiting", name: "Verifying", type: "started" },
                  { id: "rework", name: "Rework", type: "started" },
                ],
              },
            },
          },
        } as T;
      },
      () => {},
      async (_identifier, body) => {
        deliveries++;
        assert.match(body, new RegExp(head));
        assert.equal(
          body,
          "Independent verification failed for `" +
            head +
            "`.\n\nExpected\n\n    team-a\n\nObserved\n\n    service\n\nReproduce\n\n    node verify.mjs",
        );
        assert.match(body, /team-a[\s\S]+service[\s\S]+node verify\.mjs/);
        return deliveries > 1;
      },
    )!;
  await mirror()();
  assert.equal(deliveries, 0);
  status = "waiting";
  await mirror()();
  assert.equal(writes, 0);
  assert.equal(await lab.launch(), 1);
  await mirror()();
  assert.equal(writes, 1);
  assert.equal(lab.store.countEvents(first, gitLabRetryDispatchedEvent), 0);
  lab.restart();
  await mirror()();
  await mirror()();
  assert.equal(writes, 1);
  assert.equal(lab.store.countEvents(first, gitLabRetryDispatchedEvent), 1);
  assert.deepEqual((await Promise.all([lab.launch(), lab.launch()])).sort(), [0, 1]);
  assert.equal(lab.canVerify(requirement(first, 1, 1), 2), true);
  await lab.publish(
    "failed-2",
    receipt({
      verification: "failed",
      intentId: undefined,
      generation: 1,
      attempt: 2,
      verificationId: "failed-two",
      head: next,
      failure: { expected: "team-a", observed: "service", reproduce: "node verify.mjs" },
    }),
  );
  await lab.poll();
  lab.restart();
  status = "waiting";
  await mirror()();
  assert.equal(writes, 1);
  assert.equal(await lab.launch(), 1);
  assert.equal(lab.state()?.state, "implementation-budget-exhausted");
  assert.equal(await lab.launch("ENG-2"), 0);
});

test("a forged Done cannot dispatch configured callbacks for managed tasks; legacy hooks still run", async (context) => {
  const lab = await fixture(context);
  await lab.publish("requirement", requirement(first, 1, 1));
  await lab.poll();
  const dispatched: string[] = [];
  const hooks = [
    {
      id: "deploy",
      status: "Done",
      run: ({ issue }: { issue: { identifier: string } }) => {
        dispatched.push(issue.identifier);
      },
    },
  ];
  for (const id of [first, second]) {
    const task = lab.store.setParentMessage(id, "C1", "1.0", "");
    lab.store.updateTaskStatus(id, "Done");
    lab.store.addEvent(createPendingStatusHookEvent(hooks, task, "Todo", "Done")!);
  }
  lab.restart();
  await deliverPendingStatusHooks({
    hooks,
    store: lab.store,
    watcherChannelId: "C1",
    slackClient: { chat: { postMessage: async () => {} } },
  });
  assert.deepEqual(dispatched, ["ENG-2"]);
  assert.equal(lab.store.countEvents(first, "status_hook_suppressed"), 1);
  assert.equal(lab.state()?.state, "awaiting-verification");
});

test("duplicate files and concurrent poll calls yield one confirmation, then stay quiet", async (context) => {
  const lab = await fixture(context);
  lab.target(head);
  lab.mrs.set(1, lab.mr(1, "merged"));
  await lab.publish("intent", receipt());
  await lab.publish("duplicate", receipt());
  await Promise.all([lab.poll(), lab.poll()]);
  lab.restart();
  const calls = lab.requests.length;
  await lab.poll();
  assert.equal(lab.requests.length, calls);
  for (const type of [
    gitLabVerificationEvent,
    gitLabIntentEvent,
    gitLabAttemptEvent,
    gitLabObservationEvent,
    gitLabResolutionEvent,
  ]) {
    assert.equal(lab.store.countEvents(first, type), 1);
  }
});

test("a late old intent and conflicting IDs leave the newer receipt and confirmation intact", async (context) => {
  const lab = await fixture(context);
  lab.target(next);
  lab.mrs.set(1, lab.mr(1, "merged", next));
  await lab.publish(
    "new",
    receipt({ head: next, base: head, verificationId: "verify-new", intentId: "intent-new" }),
  );
  await lab.poll();
  await lab.publish("old", receipt());
  await lab.poll();
  assert.deepEqual(
    lab.observations().map(({ state }) => state),
    ["unconfirmed", "confirmed"],
  );
  await lab.publish("conflicting", receipt({ head: next }));
  await lab.poll();
  assert.equal(lab.observations().filter(({ state }) => state === "confirmed").length, 1);
  assert.equal(lab.observations().find(({ state }) => state === "confirmed").mergedHead, next);
  assert.equal(lab.store.countEvents(first, gitLabVerificationEvent), 2);
  assert.ok(lab.messages.includes('GitLab receipt skipped: "conflicting.json"'));
});

test("unavailable GitLab does not stop other tasks, and a reserved attempt survives restart", async (context) => {
  const lab = await fixture(context);
  lab.failures.add(1);
  await lab.publish("blocked", receipt());
  await lab.poll();
  const event = lab.store.getLatestEvent(first, gitLabIntentEvent)!;
  // Model an exit after recording the start of the second observation.
  lab.store.addEvent({ taskId: first, type: gitLabAttemptEvent, body: String(event.id) });
  lab.restart();
  lab.target(next);
  await lab.publish(
    "ok",
    receipt({
      taskId: second,
      mrIid: 2,
      head: next,
      base: head,
      intentId: "intent-2",
      verificationId: "verify-2",
    }),
  );
  await lab.poll();
  assert.equal(lab.observations(second)[0].state, "confirmed");
  assert.equal(lab.observations()[0].attempt, 3);
  assert.equal(lab.observations()[0].reason, "unavailable");
  lab.restart();
  const calls = lab.requests.length;
  await lab.poll();
  await lab.poll();
  assert.equal(lab.requests.length, calls);
  assert.equal(lab.observations()[0].state, "exhausted");
  assert.equal(lab.store.countEvents(first, gitLabAttemptEvent), 3);
});

test("failed receipts, mismatched merge history, and unproven ancestry cannot confirm", async (context) => {
  const lab = await fixture(context);
  lab.ancestry(base);
  lab.target(newerBase);
  lab.mrs.set(1, lab.mr(1, "merged"));
  await lab.publish(
    "failed",
    receipt({ verification: "failed", intentId: undefined, verificationId: "fail" }),
  );
  await lab.publish("illegal", receipt({ verification: "failed" }));
  await lab.publish("valid", receipt());
  await lab.poll();
  const intentCount = lab.store.countEvents(first, gitLabIntentEvent);
  assert.equal(intentCount, 1);
  assert.equal(lab.observations()[0].reason, "mismatch");
  lab.parents.set(head, [next]);
  await lab.poll();
  assert.equal(lab.observations()[0].state, "unconfirmed");
  assert.equal(lab.store.countEvents(first, gitLabResolutionEvent), 0);
});

test("fast-forward diff proof requires the observed project policy and exact recorded revision", async (context) => {
  const lab = await fixture(context);
  const snapshot = Object.assign(lab.mr(1, "merged"), {
    merge_commit_sha: null,
    squash_commit_sha: null,
    diff_refs: { head_sha: head, base_sha: base },
  });
  lab.mrs.set(1, snapshot);
  lab.target(next);
  lab.settings.automatic_rebase_enabled = true;
  await lab.publish("intent", receipt());
  await lab.poll();
  assert.equal(lab.observations()[0].state, "unconfirmed");
  lab.settings.automatic_rebase_enabled = false;
  snapshot.diff_refs.base_sha = newerBase;
  await lab.poll();
  assert.equal(lab.observations()[0].state, "unconfirmed");
  snapshot.diff_refs.base_sha = base;
  await lab.poll();
  assert.equal(lab.observations()[0].state, "confirmed");
  assert.equal(lab.observations()[0].reference, "fast-forward-diff");
});

test(
  "an inbox receipt writable by other users is ignored on POSIX",
  { skip: !process.getuid },
  async (context) => {
    const lab = await fixture(context);
    await lab.publish("unsafe", receipt());
    await lab.changeMode("unsafe", 0o666);
    await lab.poll();
    assert.equal(lab.store.countEvents(first, gitLabIntentEvent), 0);
    assert.equal(lab.requests.length, 0);
  },
);

// Review of 391cdc4: merge observation used one (project-1-scoped) read token for every project, so
// merges in a second instance's project were never confirmed.
test("merge observation reads each project with that project's own read token", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "watcher-bindings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const binding = (id: number, readToken: string) =>
    [
      `AXIOM_GITLAB_PROJECT_ID=${id}`,
      `AXIOM_GITLAB_PROJECT_PATH=root/p${id}`,
      `AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE=${directory}/unused`,
      `AXIOM_GITLAB_READ_TOKEN_FILE=${readToken}`,
      `AXIOM_GITLAB_GATE_TOKEN_FILE=${directory}/unused`,
    ].join("\n");
  await writeFile(join(directory, "p2-read.token"), "token-p2\n");
  await writeFile(join(directory, "axiom-self.env"), binding(2, join(directory, "p2-read.token")));
  await writeFile(join(directory, "broken.env"), binding(3, join(directory, "missing.token")));
  const seen: string[] = [];
  const request: typeof fetch = async (input, options) => {
    const token = (options?.headers as Record<string, string>)["PRIVATE-TOKEN"];
    seen.push(`${new URL(String(input)).pathname.split("/")[4]}:${token}`);
    return new Response(null, { status: 404 });
  };
  const reports: string[] = [];
  const observe = createProjectObserver(instance, "default-read", directory, request, (m) =>
    reports.push(m),
  );
  const revision = (projectId: number) => ({
    instance,
    projectId,
    mrIid: 1,
    target: "main" as const,
    head,
    base,
    policyVersion: "p",
  });
  for (const id of [1, 2, 9]) await observe(revision(id));
  assert.deepEqual([...new Set(seen)].sort(), ["1:default-read", "2:token-p2", "9:default-read"]);
  // A binding whose read token cannot be read never confirms and sends no request.
  seen.length = 0;
  assert.deepEqual(await observe(revision(3)), { state: "unconfirmed", reason: "unavailable" });
  assert.equal(seen.length, 0);
  assert.ok(reports.some((m) => /project 3 could not be read/.test(m)));
});

async function conflictLab(context: TestContext) {
  const lab = await fixture(context);
  lab.store.recordGitLabRequirement(parseGitLabRequirement(requirement(first, 1, 1)));
  const add = (type: string, value: unknown) =>
    lab.store.addEvent({ taskId: first, type, actor: "watcher", body: JSON.stringify(value) });
  const conflict = (generation: number, attempt: number) =>
    add(conflictEvent, {
      slot: [generation, attempt],
      head: attempt === 1 ? head : next,
      base,
      files: ["src/a.ts"],
    });
  return { ...lab, add, conflict };
}

for (const attempt of [3, 4, 5, 2.5])
  test("gate attempt " + attempt, async (context) => {
    const lab = await conflictLab(context);
    const child = spawn(
      process.execPath,
      [
        "--import",
        "data:text/javascript,globalThis.fetch=()=>{throw Error('fixture-fetch')}",
        "scripts/codex-workflow-gate.mjs",
      ],
      { cwd: fileURLToPath(new URL("../../../", import.meta.url)) },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(
      JSON.stringify({
        instance,
        projectId: 1,
        iid: 1,
        token: "fixture",
        base,
        report: { sha: head },
        inbox: lab.directory,
        binding: { watcherDb: lab.path, taskId: first, generation: 1, attempt },
      }),
    );
    await new Promise((resolve) => child.on("close", resolve));
    assert.match(
      stderr,
      attempt === 3 || attempt === 4 ? /fixture-fetch/ : /Invalid isolated GitLab gate input/,
    );
    if (!Number.isInteger(attempt)) return;
    const current = () => lab.canVerify(requirement(first, 1, 1), attempt);
    lab.add(gitLabLaunchReservedEvent, [1, attempt]);
    lab.conflict(2, 1);
    assert.equal(current(), false);
    lab.conflict(1, 1);
    assert.equal(current(), attempt === 3);
    lab.conflict(1, 2);
    assert.equal(current(), attempt <= 4);
  });

test("conflict consumes no failed verdict and forbids receipts for its slot and head", async (context) => {
  const lab = await conflictLab(context);
  const launch = () => reserveGitLabLaunch(lab.db, first);
  assert.equal(launch(), 1);
  lab.conflict(1, 1);
  const fail = (attempt: number, sha: string) =>
    lab.store.recordGitLabReceipt(
      parseGitLabReceipt(
        receipt({
          attempt,
          generation: 1,
          head: sha,
          verification: "failed",
          verificationId: "fail-" + attempt,
          intentId: undefined,
          failure: { expected: "x", observed: "y", reproduce: "test" },
        }),
      ),
    );
  assert.throws(() => fail(1, next), /Invalid GitLab implementation attempt/);
  lab.add(gitLabRetryReservedEvent, [1, 2, head]);
  assert.equal(launch(), 2);
  assert.throws(() => fail(2, head), /Invalid GitLab implementation attempt/);
  fail(2, next);
  assert.equal(lab.state()?.state, "awaiting-verification");
  lab.add(gitLabRetryReservedEvent, [1, 3, "fail-2"]);
  assert.equal(launch(), 3);
  fail(3, newerBase);
  assert.equal(lab.state()?.state, "implementation-budget-exhausted");
  assert.equal(launch(), undefined);
});

for (const fresh of [true, false])
  for (const script of ["gitlab-verification-job", "gitlab-rebase-candidate"])
    test(script + " exits 3 for the conflicted head, fresh slot=" + fresh, async (context) => {
      const lab = await conflictLab(context);
      lab.add(gitLabLaunchReservedEvent, [1, 1]);
      lab.conflict(1, 1);
      lab.add(gitLabRetryReservedEvent, [1, 2, head]);
      if (fresh) lab.add(gitLabLaunchReservedEvent, [1, 2]);
      const dir = lab.directory;
      const token = join(dir, "token");
      await writeFile(token, "fixture");
      await writeFile(
        join(dir, "ENG-1.json"),
        JSON.stringify({
          id: "fixture-v1",
          paths: ["src/a.ts"],
          preservedPaths: [],
          maxBytes: 100,
          acceptanceCount: 1,
        }),
      );
      const preload = join(dir, "fixture.mjs");
      await writeFile(
        preload,
        `
 import cp from "node:child_process";
 import {syncBuiltinESMExports} from "node:module";
 cp.execFileSync=(cmd,args)=>{
 if(cmd!=="git")throw Error(cmd);
 if(args.includes("symbolic-ref"))return "main";
 if(args.includes("rev-parse"))return args.at(-1).endsWith("lab-eng-1")?"${head}":"${base}";
 if(args.some(a=>["init","fetch","status"].includes(a)))return "";
 throw Error("unexpected git operation");
 };
 syncBuiltinESMExports();
 globalThis.fetch=async()=>Response.json({http_url_to_repo:"${instance}/lab/project.git",state:"opened",sha:"${head}",commit:{id:"${base}"},parent_ids:["${base}"],id:"${base}"});
 `,
      );
      const result = spawnSync(
        process.execPath,
        [
          "--conditions=test",
          "--import",
          preload,
          fileURLToPath(new URL("../../../scripts/" + script + ".mjs", import.meta.url)),
          first,
        ],
        {
          encoding: "utf8",
          env: {
            AXIOM_SERVICE: "service-a",
            AXIOM_GITLAB_INSTANCE: instance,
            AXIOM_GITLAB_PROJECT_ID: "1",
            AXIOM_GITLAB_PROJECT_PATH: "lab/project",
            AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE: token,
            AXIOM_GITLAB_GATE_TOKEN_FILE: token,
            AXIOM_POLICY_DIR: dir,
            AXIOM_WATCHER_DB: lab.path,
            AXIOM_GITLAB_INBOX: dir,
            AXIOM_EVIDENCE_DIR: dir,
            AXIOM_VERIFY_STAGE_ROOT: dir,
          },
        },
      );
      assert.equal(result.status, 3, result.stderr);
    });
