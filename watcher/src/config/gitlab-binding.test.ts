import assert from "node:assert/strict";
import { test } from "node:test";

import { gitLabEnvFor, parseGitLabBinding, serviceOfTask } from "./gitlab-binding.ts";

const binding = (id: number, name: string) =>
  [
    `AXIOM_GITLAB_PROJECT_ID=${id}`,
    `AXIOM_GITLAB_PROJECT_PATH=root/${name}`,
    `AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE=/s/${name}-implementer.token`,
    `AXIOM_GITLAB_READ_TOKEN_FILE=/s/${name}-read.token`,
    `AXIOM_GITLAB_GATE_TOKEN_FILE=/s/${name}-merge.token`,
  ].join("\n");
const labEnv = {
  AXIOM_SERVICE: "axiom-lab",
  AXIOM_GITLAB_PROJECT_ID: "1",
  AXIOM_GITLAB_PROJECT_PATH: "root/lab",
  AXIOM_GITLAB_GATE_TOKEN_FILE: "/s/lab-merge.token",
  AXIOM_POLICY_DIR: "/p",
};
const files = (entries: Record<string, string>) => (path: string) => entries[path];

test("each service gets its own project and tokens from its binding file", () => {
  const read = files({
    "/b/axiom-self.env": binding(2, "self"),
    "/b/axiom-lab.env": binding(1, "lab"),
  });
  const env = { ...labEnv, AXIOM_GITLAB_SERVICES_DIR: "/b" };
  const self = gitLabEnvFor(env, "axiom-self", read);
  assert.equal(self.AXIOM_SERVICE, "axiom-self");
  assert.equal(self.AXIOM_GITLAB_PROJECT_ID, "2");
  assert.equal(self.AXIOM_GITLAB_GATE_TOKEN_FILE, "/s/self-merge.token");
  assert.equal(self.AXIOM_POLICY_DIR, "/p");
  assert.equal(gitLabEnvFor(env, "axiom-lab", read).AXIOM_GITLAB_PROJECT_ID, "1");
});

test("a service without a binding never falls back to another project's values", () => {
  const read = files({ "/b/axiom-lab.env": binding(1, "lab") });
  // Even when AXIOM_SERVICE already names the service (as in a Symphony child), a missing file fails.
  const child = { ...labEnv, AXIOM_SERVICE: "axiom-self", AXIOM_GITLAB_SERVICES_DIR: "/b" };
  assert.throws(() => gitLabEnvFor(child, "axiom-self", read), /no binding for service axiom-self/);
  assert.throws(() => gitLabEnvFor({ ...labEnv }, "axiom-self", read), /no binding/);
  // Single-project mode keeps working for the service named in lab.env.
  assert.equal(gitLabEnvFor({ ...labEnv }, "axiom-lab", read).AXIOM_GITLAB_PROJECT_ID, "1");
  // A project id without a service name is ambiguous: refused.
  assert.throws(
    () => gitLabEnvFor({ AXIOM_GITLAB_PROJECT_ID: "1" }, "axiom-self", read),
    /no binding/,
  );
  // Review of 391cdc4: leftover path/token settings without service and id must not leak.
  for (const key of [
    "AXIOM_GITLAB_PROJECT_PATH",
    "AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE",
    "AXIOM_GITLAB_GATE_TOKEN_FILE",
    "AXIOM_GITLAB_READ_TOKEN_FILE",
    "AXIOM_GITLAB_INBOX",
  ])
    assert.throws(() => gitLabEnvFor({ [key]: "/s/lab" }, "axiom-self", read), /no binding/, key);
  // The instance URL alone carries no project or credential.
  assert.equal(
    gitLabEnvFor({ AXIOM_GITLAB_INSTANCE: "http://127.0.0.1:8929" }, "plain", read).AXIOM_SERVICE,
    "plain",
  );
});

test("without any GitLab configuration, an instance only gets its own service name", () => {
  const env = gitLabEnvFor({ PATH: "/bin" }, "plain", () => undefined);
  assert.deepEqual(env, { PATH: "/bin", AXIOM_SERVICE: "plain" });
});

test("binding files may hold only the binding keys, each once, with absolute token paths", () => {
  const good = binding(2, "self");
  assert.equal(parseGitLabBinding(good).AXIOM_GITLAB_PROJECT_ID, "2");
  assert.throws(() => parseGitLabBinding(`${good}\nAXIOM_POLICY_DIR=/tmp/weak`), /not allowed/);
  assert.throws(() => parseGitLabBinding(`${good}\nAXIOM_GITLAB_PROJECT_ID=3`), /duplicate/);
  assert.throws(() => parseGitLabBinding(good.replace(/\nAXIOM_GITLAB_GATE.*/, "")), /missing/);
  assert.throws(
    () => parseGitLabBinding(good.replace("=/s/self-read", "=s/self-read")),
    /absolute/,
  );
  assert.throws(() => parseGitLabBinding(good.replace("=2", "=0")), /project id/);
  assert.throws(() => parseGitLabBinding(`${good}\nnot a line`), /malformed/);
});

test("service names and task ids are validated", () => {
  assert.equal(serviceOfTask("axiom-self:AXL-40"), "axiom-self");
  for (const bad of ["../x:AXL-1", "axiom-self", "Axiom:AXL-1", "axiom-self:axl-1"])
    assert.throws(() => serviceOfTask(bad), /bad task id/, bad);
  assert.throws(
    () => gitLabEnvFor({ AXIOM_GITLAB_SERVICES_DIR: "/b" }, "../etc", () => ""),
    /service name/,
  );
  assert.throws(() => gitLabEnvFor({ AXIOM_GITLAB_SERVICES_DIR: "b" }, "x", () => ""), /absolute/);
});
