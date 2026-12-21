import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("./run-node-policy.mjs", import.meta.url));

// A stand-in for `podman run` that enforces what the real container needs: the verifier runs as
// UID 65534, so every staged directory must be world-searchable and every file world-readable.
// It then runs the requested node command in the staged directory.
const fakePodman = `#!/usr/bin/env node
const { readdirSync, statSync } = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] !== "run") process.exit(0);
if (process.env.FAKE_PODMAN_BROKEN) process.exit(1);
const stage = args[args.indexOf("--volume") + 1].split(":")[0];
const readable = (path) => {
  const stat = statSync(path);
  if (stat.isDirectory()) return (stat.mode & 0o005) === 0o005 && readdirSync(path).every((name) => readable(join(path, name)));
  return (stat.mode & 0o004) === 0o004;
};
if (!readable(stage)) { process.stderr.write("EACCES\\n"); process.exit(1); }
const command = args.slice(args.indexOf("node") + 1);
const result = spawnSync(process.execPath, command, { cwd: stage, stdio: "inherit", env: { ...process.env, NO_COLOR: "1" } });
process.exit(result.status ?? 1);
`;

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "axiom-run-node-policy-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "podman"), fakePodman);
  chmodSync(join(bin, "podman"), 0o755);
  const policies = join(root, "policies");
  mkdirSync(policies);
  writeFileSync(
    join(policies, "T-1.json"),
    JSON.stringify({
      id: "t-1-double-v1",
      paths: ["src/double.ts", "src/double.test.ts"],
      preservedPaths: [],
      maxBytes: 16384,
      acceptanceCount: 2,
      runner: {
        kind: "node-test",
        image: "docker.io/library/node:24@sha256:" + "0".repeat(64),
        candidateTests: ["src/double.test.ts"],
        acceptance: "T-1.acceptance.test.ts",
      },
    }),
  );
  writeFileSync(
    join(policies, "T-1.acceptance.test.ts"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\n' +
      'import { double } from "../src/double.ts";\n' +
      'test("doubles", () => assert.equal(double(2), 4));\n' +
      'test("doubles zero", () => assert.equal(double(0), 0));\n',
  );
  const work = join(root, "work");
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src/double.ts"), "export const double = (n: number) => n * 2;\n");
  writeFileSync(
    join(work, "src/double.test.ts"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\n' +
      'import { double } from "./double.ts";\ntest("two", () => assert.equal(double(1), 2));\n',
  );
  const git = (...args) => execFileSync("git", args, { cwd: work, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "c");
  const sha = git("rev-parse", "HEAD");
  const run = (extraEnv = {}) => {
    const previous = process.umask(0o077);
    try {
      return spawnSync(process.execPath, [runner, work, sha, join(policies, "T-1.json")], {
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: root,
          AXIOM_CONTAINER_CLI: "podman",
          AXIOM_VERIFY_STAGE_ROOT: root,
          ...extraEnv,
        },
      });
    } finally {
      process.umask(previous);
    }
  };
  return { run };
}

// Regression for 07B: under the Watcher unit's UMask=0077 the staged candidate was unreadable for
// the container user, and the runner reported a correct candidate as 0/12 with failing tests.
test("a correct candidate passes when the verifier runs with umask 077", (context) => {
  const { run } = fixture(context);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.protectedAcceptance, [true, true]);
  assert.equal(report.candidateTestsPassed, true);
  assert.equal(report.failure, undefined);
});

test("a container that produces no results is unusable, never a verdict", (context) => {
  const { run } = fixture(context);
  const result = run({ FAKE_PODMAN_BROKEN: "1" });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "", "no report means no receipt can be published");
  assert.match(result.stderr, /reported no results/);
});
