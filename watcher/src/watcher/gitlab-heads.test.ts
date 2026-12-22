import assert from "node:assert/strict";
import { test } from "node:test";

import { readGitLabHeads, type GitLabHeadsDeps } from "./gitlab-heads.ts";

const token = "glpat-READONLY-example-0123";
const env = {
  AXIOM_GITLAB_INSTANCE: "http://127.0.0.1:8929",
  AXIOM_GITLAB_PROJECT_ID: "1",
  AXIOM_GITLAB_READ_TOKEN_FILE: "/secrets/read.token",
  AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE: "/secrets/implementer.token",
};
const requirement = { instance: "http://127.0.0.1:8929", projectId: 1, mrIid: 18, target: "main" };
const head = "a".repeat(40);
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function deps(overrides: Partial<GitLabHeadsDeps> = {}, files: Record<string, string> = {}) {
  const calls: { url: string; token: string | null }[] = [];
  const d: GitLabHeadsDeps = {
    env,
    readFile: (file) => {
      const content = { "/secrets/read.token": `${token}\n`, ...files }[file];
      if (content === undefined)
        throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
      return content;
    },
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, token: new Headers(init.headers).get("PRIVATE-TOKEN") });
      return url.includes("/merge_requests/")
        ? json(200, { state: "opened", sha: head })
        : json(200, { commit: { id: head } });
    }) as typeof fetch,
    ...overrides,
  };
  return { d, calls };
}

async function reason(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  return "resolved";
}

test("reads both heads with the read token", async () => {
  const { d, calls } = deps();
  assert.deepEqual(await readGitLabHeads(requirement, d), {
    mergeRequestHead: head,
    targetHead: head,
  });
  assert.deepEqual(calls.map((c) => c.url).sort(), [
    "http://127.0.0.1:8929/api/v4/projects/1/merge_requests/18",
    "http://127.0.0.1:8929/api/v4/projects/1/repository/branches/main",
  ]);
  assert.ok(calls.every((c) => c.token === token));
});

test("a merge request that is not open yields undefined", async () => {
  const { d } = deps({
    fetch: (async (url: string) =>
      url.includes("/merge_requests/")
        ? json(200, { state: "merged", sha: head })
        : json(200, { commit: { id: head } })) as typeof fetch,
  });
  assert.equal(await readGitLabHeads(requirement, d), undefined);
});

test("a 403 (the implementer token's insufficient_scope, AXL-25) names the endpoint and status", async () => {
  const { d } = deps({
    fetch: (async () => json(403, { error: "insufficient_scope" })) as typeof fetch,
  });
  assert.match(
    await reason(readGitLabHeads(requirement, d)),
    /^GitLab API (merge_requests|branches) returned 403$/,
  );
});

test("missing or disallowed settings and a mismatched binding are refused before any request", async () => {
  for (const [patch, expected, req] of [
    [
      { AXIOM_GITLAB_READ_TOKEN_FILE: undefined },
      "AXIOM_GITLAB_READ_TOKEN_FILE is not set",
      requirement,
    ],
    [
      { AXIOM_GITLAB_INSTANCE: "http://gitlab.example" },
      "AXIOM_GITLAB_INSTANCE is not an allowed GitLab origin",
      requirement,
    ],
    [{ AXIOM_GITLAB_INSTANCE: "not a url" }, "AXIOM_GITLAB_INSTANCE is not a URL", requirement],
    [{ AXIOM_GITLAB_PROJECT_ID: "0" }, "AXIOM_GITLAB_PROJECT_ID is not a project id", requirement],
    [
      {},
      "the task is bound to another GitLab instance or project",
      { ...requirement, projectId: 2 },
    ],
    [
      {},
      "the task is bound to another GitLab instance or project",
      { ...requirement, instance: "https://other.example" },
    ],
  ] as const) {
    const { d, calls } = deps({ env: { ...env, ...patch } });
    assert.equal(await reason(readGitLabHeads(req, d)), expected);
    assert.equal(calls.length, 0, expected);
  }
});

test("the token value never reaches an error message", async () => {
  const secret = "FAKESECRET-9f3c";
  // A token file with control characters: fetch would echo the header value in its error.
  for (const content of [`${secret}\u0000x`, `${secret}\nsecond line`, `${secret} x`, "", "\n"]) {
    const { d, calls } = deps({}, { "/secrets/read.token": content });
    const message = await reason(readGitLabHeads(requirement, d));
    assert.equal(
      message,
      "AXIOM_GITLAB_READ_TOKEN_FILE does not hold a token",
      JSON.stringify(content),
    );
    assert.equal(calls.length, 0);
  }
  // A failing request (here: a real invalid-header error from the platform) is reported by kind only.
  const { d } = deps({
    fetch: (async () => {
      new Headers({ "PRIVATE-TOKEN": `${secret}\u0000` });
      throw new Error("unreachable");
    }) as typeof fetch,
  });
  const message = await reason(readGitLabHeads(requirement, d));
  assert.match(message, /^GitLab API (merge_requests|branches) request failed \(\w+\)$/);
  assert.ok(!message.includes(secret));
  // An unreadable token file names only the errno.
  const missing = deps({ env: { ...env, AXIOM_GITLAB_READ_TOKEN_FILE: "/secrets/missing.token" } });
  assert.equal(
    await reason(readGitLabHeads(requirement, missing.d)),
    "AXIOM_GITLAB_READ_TOKEN_FILE could not be read (ENOENT)",
  );
});

test("a reply without JSON is refused with a fixed message", async () => {
  const { d } = deps({
    fetch: (async () => new Response("<html>token</html>", { status: 200 })) as typeof fetch,
  });
  assert.match(
    await reason(readGitLabHeads(requirement, d)),
    /^GitLab API (merge_requests|branches) returned no JSON$/,
  );
});
