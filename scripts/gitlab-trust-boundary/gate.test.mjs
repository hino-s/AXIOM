import assert from "node:assert/strict";
import { test } from "node:test";
import { correctTable, createGate, requireLab, requireMergeSettings } from "./gate.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const sibling = "c".repeat(40);
const projectId = 17;

function model({
  calculator = correctTable,
  extraFile = false,
  mergeError,
  loseResponse = false,
  candidate,
} = {}) {
  let current = base;
  const parents = new Map([
    [head, base],
    [sibling, base],
  ]);
  const mergeCalls = [];
  const mrs = [head, sibling].map((sha, index) => ({
    iid: index + 1,
    sha,
    state: "opened",
    source_branch: `lab-${index + 1}`,
    target_branch: "main",
    source_project_id: projectId,
    target_project_id: projectId,
    head_pipeline: extraFile ? { id: 61, status: "success" } : null,
  }));
  const blob = (path, char) => ({ path, mode: "100644", type: "blob", id: char.repeat(40) });
  const fail = (status) => {
    throw Object.assign(new Error("modeled HTTP error"), { status });
  };

  async function request(path, options) {
    if (path === "/repository/branches/main") return { protected: true, commit: { id: current } };
    const mrRoute = /^\/merge_requests\/(\d+)(\/merge)?$/.exec(path);
    if (mrRoute) {
      const mr = mrs[Number(mrRoute[1]) - 1];
      if (!mrRoute[2]) return { ...mr };
      mergeCalls.push({ iid: mr.iid, ...options });
      if (mergeError) fail(mergeError);
      if (options.body.sha !== mr.sha) fail(409);
      if (parents.get(mr.sha) !== current) fail(422);
      current = mr.sha;
      mr.state = "merged";
      if (loseResponse) fail(503);
      return { ...mr };
    }
    if (path.startsWith("/repository/commits/")) {
      const id = path.split("/").at(-1);
      return { id, parent_ids: [parents.get(id)] };
    }
    const ref = new URL(path, "https://simulation.invalid").searchParams.get("ref");
    if (path.startsWith("/repository/tree?")) {
      const result = [
        blob(candidate?.path ?? "calculator.json", ref === base ? "1" : "2"),
        blob("rules.txt", "3"),
      ];
      if (extraFile && ref !== base) result.push(blob(".gitlab-ci.yml", "4"));
      return result;
    }
    if (path.startsWith(`/repository/files/${candidate?.path ?? "calculator.json"}?`)) {
      const bytes = Buffer.from(JSON.stringify(calculator));
      return {
        commit_id: ref,
        blob_id: "2".repeat(40),
        encoding: "base64",
        size: bytes.length,
        content: bytes.toString("base64"),
      };
    }
    throw new Error(`unexpected test path ${path}`);
  }

  return {
    gate: createGate(projectId, request, candidate),
    mergeCalls,
    mrs,
    current: () => current,
  };
}

test("a separate executable policy receives bytes for the exact revision and rejects a foreign policy on merge", async () => {
  let observations = 0;
  const { gate, mergeCalls } = model({
    candidate: {
      policy: "duration-cli-v1",
      path: "app.c",
      maxBytes: 16384,
      check(bytes, revision) {
        assert.equal(bytes.toString(), JSON.stringify(correctTable));
        assert.deepEqual(revision, { head, base });
        observations++;
        return "passed";
      },
    },
  });
  const evidence = await gate.verify(1);
  assert.equal(evidence.policy, "duration-cli-v1");
  assert.equal(observations, 1);
  assert.equal(
    (await gate.merge({ ...evidence, policy: "calculator-fast-forward-v1" })).publication,
    "withheld",
  );
  assert.equal(mergeCalls.length, 0);
  assert.equal((await gate.merge(evidence)).publication, "confirmed");
});

test("a passed result is pinned to the head and completion requires observed merged state", async () => {
  const { gate, mergeCalls, current } = model();
  const evidence = await gate.verify(1);
  assert.equal(evidence.verification, "passed");
  assert.equal(evidence.head, head);
  assert.equal(evidence.base, base);
  assert.equal(evidence.pipeline, null);
  assert.equal((await gate.merge(evidence)).publication, "confirmed");
  assert.deepEqual(mergeCalls, [
    {
      iid: 1,
      method: "PUT",
      body: {
        sha: head,
        squash: false,
        should_remove_source_branch: false,
      },
    },
  ]);
  assert.equal(current(), head);
});

test("a multi-file policy checks the exact blobs and rejects a changed preserved file", async () => {
  const names = ["src/workflow.ts", "src/workflow.test.ts"];
  const contents = [Buffer.from("implementation"), Buffer.from("test")];
  let changedPreservedFile = false;
  const gate = createGate(
    projectId,
    async (path) => {
      if (path === "/merge_requests/1")
        return {
          iid: 1,
          sha: head,
          state: "opened",
          source_project_id: projectId,
          target_project_id: projectId,
          target_branch: "main",
          source_branch: "lab-workflow",
        };
      if (path === "/repository/branches/main") return { protected: true, commit: { id: base } };
      if (path === `/repository/commits/${head}`) return { id: head, parent_ids: [base] };
      const url = new URL(path, "https://simulation.invalid");
      const current = url.searchParams.get("ref") === head;
      const blob = (path, id) => ({ path, id: id.repeat(40), mode: "100644", type: "blob" });
      if (url.pathname === "/repository/tree") {
        assert.equal(url.searchParams.get("recursive"), "true");
        return [
          { path: "src", mode: "040000", type: "tree", id: "0".repeat(40) },
          blob(names[0], current ? "1" : "2"),
          blob(names[1], current ? "3" : "4"),
          blob("package.json", current && changedPreservedFile ? "5" : "6"),
        ];
      }
      const index = names.indexOf(decodeURIComponent(url.pathname.split("/").at(-1)));
      const bytes = contents[index];
      return {
        commit_id: head,
        blob_id: (index ? "3" : "1").repeat(40),
        encoding: "base64",
        size: bytes.length,
        content: bytes.toString("base64"),
      };
    },
    {
      paths: names,
      preservedPaths: ["package.json"],
      maxBytes: 64,
      policy: "codex-workflow-v1",
      check(files, revision) {
        assert.deepEqual(revision, { head, base });
        assert.deepEqual(
          names.map((name) => files[name]),
          contents,
        );
        return "passed";
      },
    },
  );
  assert.equal((await gate.verify(1)).verification, "passed");
  changedPreservedFile = true;
  assert.equal((await gate.verify(1)).verification, "out-of-scope");
});

// A repository larger than one API page (AXIOM itself has hundreds of files): the gate must read
// every page of the tree, so an extra file on a later page is still out of scope.
function pagedGate({
  files,
  extraOnPage2 = false,
  pageSize = 100,
  maxEntries,
  ignorePage = false,
  nonArray = false,
  modes = {},
}) {
  const pages = [];
  const gate = createGate(
    projectId,
    async (path) => {
      if (path === "/merge_requests/1")
        return {
          iid: 1,
          sha: head,
          state: "opened",
          source_project_id: projectId,
          target_project_id: projectId,
          target_branch: "main",
          source_branch: "lab-big",
        };
      if (path === "/repository/branches/main") return { protected: true, commit: { id: base } };
      if (path === `/repository/commits/${head}`) return { id: head, parent_ids: [base] };
      const url = new URL(path, "https://simulation.invalid");
      const current = url.searchParams.get("ref") === head;
      if (url.pathname === "/repository/tree") {
        assert.equal(url.searchParams.get("per_page"), String(pageSize));
        if (nonArray) return { message: "not a list" };
        const page = ignorePage ? 1 : Number(url.searchParams.get("page") ?? "1");
        pages.push(page);
        const all = [
          { path: "src", mode: "040000", type: "tree", id: "0".repeat(40) },
          ...files.map((name, i) => ({
            path: name,
            id: (i === 0 && current ? "1" : "2").repeat(40),
            mode: modes[name]?.[current ? 1 : 0] ?? "100644",
            type: modes[name]?.[current ? 1 : 0] === "160000" ? "commit" : "blob",
          })),
        ];
        if (extraOnPage2 && current)
          all.splice(pageSize, 0, {
            path: "src/extra.ts",
            id: "9".repeat(40),
            mode: "100644",
            type: "blob",
          });
        return all.slice((page - 1) * pageSize, page * pageSize);
      }
      const bytes = Buffer.from("changed");
      return {
        commit_id: head,
        blob_id: "1".repeat(40),
        encoding: "base64",
        size: bytes.length,
        content: bytes.toString("base64"),
      };
    },
    {
      paths: [files[0]],
      preservedPaths: files.slice(1),
      maxBytes: 64,
      policy: "codex-workflow-v1",
      maxTreeEntries: maxEntries,
      check: () => "passed",
    },
  );
  return { gate, pages };
}
const manyFiles = Array.from({ length: 250 }, (_, i) => `src/f${String(i).padStart(3, "0")}.ts`);

test("a tree spanning several pages is read completely and can pass", async () => {
  const { gate, pages } = pagedGate({ files: manyFiles });
  assert.equal((await gate.verify(1)).verification, "passed");
  assert.ok(pages.includes(3), `pages read: ${pages}`);
});

test("an extra file on a later page is out of scope, even when the first page matches exactly", async () => {
  const { gate } = pagedGate({ files: manyFiles.slice(0, 99), extraOnPage2: true });
  assert.equal((await gate.verify(1)).verification, "out-of-scope");
});

test("a tree beyond the entry limit fails closed", async () => {
  const { gate } = pagedGate({ files: manyFiles, maxEntries: 120 });
  await assert.rejects(() => gate.verify(1), /entry limit/);
});

test("a server that ignores the page parameter stops at the entry limit instead of looping", async () => {
  const { gate, pages } = pagedGate({ files: manyFiles, ignorePage: true });
  await assert.rejects(() => gate.verify(1), /entry limit/);
  assert.ok(pages.length < 200, `pages read: ${pages.length}`);
});

test("a non-array tree response fails closed", async () => {
  const { gate } = pagedGate({ files: manyFiles, nonArray: true });
  await assert.rejects(() => gate.verify(1), /unexpected repository tree response/);
});

test("an incorrect result cannot reach the merge API", async () => {
  const { gate, mergeCalls, current } = model({ calculator: { ...correctTable, "1+1": 7 } });
  const evidence = await gate.verify(1);
  assert.equal(evidence.verification, "behavior-mismatch");
  assert.equal((await gate.merge(evidence)).publication, "withheld");
  assert.deepEqual(mergeCalls, []);
  assert.equal(current(), base);
});

test("candidate CI files and candidate pipeline success cannot replace the fixed policy", async () => {
  const { gate, mergeCalls } = model({ extraFile: true });
  const evidence = await gate.verify(1);
  assert.equal(evidence.pipeline, 61);
  assert.equal(evidence.verification, "out-of-scope");
  assert.equal((await gate.merge(evidence)).publication, "withheld");
  assert.deepEqual(mergeCalls, []);
});

test("replacing the MR head invalidates old evidence both before and after preflight", async () => {
  const { gate, mrs, mergeCalls, current } = model();
  const evidence = await gate.verify(1);
  mrs[0].sha = sibling;
  assert.equal((await gate.merge(evidence)).publication, "stale");
  assert.deepEqual(mergeCalls, []);

  mrs[0].sha = head;
  const raceResult = await gate.merge(evidence, () => {
    mrs[0].sha = sibling;
  });
  assert.equal(raceResult.publication, "unconfirmed");
  assert.equal(raceResult.httpStatus, 409);
  assert.equal(mergeCalls[0].body.sha, head);
  assert.equal(current(), base);
});

test("old base evidence is withheld and rechecking the stale candidate fails", async () => {
  const { gate, mergeCalls, current } = model();
  const second = await gate.verify(2);
  assert.equal((await gate.merge(await gate.verify(1))).publication, "confirmed");
  assert.equal((await gate.merge(second)).publication, "stale");
  assert.equal((await gate.verify(2)).verification, "unexpected-parent");
  assert.equal(mergeCalls.length, 1);
  assert.equal(current(), head);
});

test("two sibling candidates reach merge after both preflights, with only one confirmed", async () => {
  const { gate, mergeCalls, current } = model();
  const evidence = await Promise.all([gate.verify(1), gate.verify(2)]);
  const barrier = Promise.withResolvers();
  let ready = 0;
  const outcomes = await Promise.all(
    evidence.map((receipt) =>
      gate.merge(receipt, async () => {
        if (++ready === 2) barrier.resolve();
        await barrier.promise;
      }),
    ),
  );
  assert.equal(mergeCalls.length, 2);
  const confirmed = outcomes.filter((outcome) => outcome.publication === "confirmed");
  assert.equal(confirmed.length, 1);
  assert.equal(current(), confirmed[0].head);
  assert.equal(outcomes.find((outcome) => outcome.publication === "unconfirmed").httpStatus, 422);
});

test("API failure and a lost response after publication both remain unconfirmed", async () => {
  for (const options of [{ mergeError: 503 }, { loseResponse: true }]) {
    const { gate, current } = model(options);
    const result = await gate.merge(await gate.verify(1));
    assert.equal(result.publication, "unconfirmed");
    assert.equal(result.httpStatus, 503);
    assert.equal(current(), options.loseResponse ? head : base);
  }
});

test("unknown rebase behavior and competing branch rules block the verifier", () => {
  const project = {
    id: projectId,
    path: "trust-boundary-lab-example",
    visibility: "private",
    default_branch: "main",
    builds_access_level: "disabled",
    merge_method: "ff",
    squash_option: "never",
    only_allow_merge_if_pipeline_succeeds: false,
    automatic_rebase_enabled: false,
  };
  const rule = {
    name: "main",
    allow_force_push: false,
    push_access_levels: [{ access_level: 0 }],
    merge_access_levels: [{ access_level: 40 }],
  };
  assert.doesNotThrow(() => requireLab(project, projectId));
  assert.doesNotThrow(() => requireMergeSettings(project, [rule], "19.4.0"));
  assert.throws(() => requireLab({ ...project, visibility: "public" }, projectId), /private/);
  assert.throws(
    () => requireMergeSettings({ ...project, automatic_rebase_enabled: true }, [rule], "19.4.0"),
    /settings/,
  );
  assert.throws(
    () =>
      requireMergeSettings({ ...project, automatic_rebase_enabled: undefined }, [rule], "18.11.0"),
    /settings/,
  );
  assert.doesNotThrow(() =>
    requireMergeSettings({ ...project, automatic_rebase_enabled: undefined }, [rule], "17.11.0"),
  );
  assert.throws(() => requireMergeSettings(project, [rule, { name: "*" }], "19.4.0"), /settings/);
});

test("preserved executables pass only when mode and content are unchanged; changeable files stay plain", async () => {
  const files = manyFiles.slice(0, 5);
  const exec = files[3];
  assert.equal(
    (await pagedGate({ files, modes: { [exec]: ["100755", "100755"] } }).gate.verify(1))
      .verification,
    "passed",
  );
  assert.equal(
    (await pagedGate({ files, modes: { [exec]: ["100755", "100644"] } }).gate.verify(1))
      .verification,
    "out-of-scope",
  );
  assert.equal(
    (await pagedGate({ files, modes: { [files[0]]: ["100644", "100755"] } }).gate.verify(1))
      .verification,
    "out-of-scope",
  );
  assert.equal(
    (await pagedGate({ files, modes: { [exec]: ["120000", "120000"] } }).gate.verify(1))
      .verification,
    "out-of-scope",
  );
  // A gitlink (submodule) is listed by GitLab with type "commit".
  assert.equal(
    (await pagedGate({ files, modes: { [exec]: ["160000", "160000"] } }).gate.verify(1))
      .verification,
    "out-of-scope",
  );
});
