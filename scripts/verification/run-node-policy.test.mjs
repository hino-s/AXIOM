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
const { lstatSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] !== "run") process.exit(0);
if (process.env.FAKE_PODMAN_BROKEN) process.exit(1);
const stage = args[args.indexOf("--volume") + 1].split(":")[0];
const readable = (path) => {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return true;
  if (stat.isDirectory()) return (stat.mode & 0o005) === 0o005 && readdirSync(path).every((name) => readable(join(path, name)));
  return (stat.mode & 0o004) === 0o004;
};
if (!readable(stage)) { process.stderr.write("EACCES\\n"); process.exit(1); }
// The pinned image's /deps is stood in for by the fixture's deps directory.
const command = args.slice(args.indexOf("node") + 1).map((a) => (a.startsWith("/deps/") ? process.env.FAKE_DEPS + a.slice(5) : a));
const result = spawnSync(process.execPath, command, { cwd: stage, stdio: "inherit", env: { ...process.env, NO_COLOR: "1" } });
process.exit(result.status ?? 1);
`;

// A stand-in for the image's formatter (oxfmt --check): a file containing UNFORMATTED is reported
// the way oxfmt reports it; FAKE_FORMAT_BROKEN makes it fail without a report.
const fakeFormatter = `
const { readFileSync, existsSync } = require("node:fs");
if (process.env.FAKE_FORMAT_BROKEN) { console.log("internal error"); process.exit(1); }
if (!existsSync(".oxfmtrc.json")) { console.log("no configuration"); process.exit(2); }
const args = process.argv.slice(2);
for (const flag of ["--check", "--threads=1", "--disable-nested-config", "--config=.oxfmtrc.json"])
  if (!args.includes(flag)) { console.log("missing " + flag); process.exit(2); }
const files = args.filter((a) => !a.startsWith("--"));
console.log("Checking formatting...");
const broken = files.filter((f) => readFileSync(f, "utf8").includes("SYNTAX_ERROR"));
const bad = files.filter((f) => readFileSync(f, "utf8").includes("UNFORMATTED"));
for (const f of bad) console.log(f + " (0ms)");
if (broken.length) {
  // Like oxfmt: parse errors go to stderr.
  for (const f of broken) console.error("  x Unexpected token\\n   ,-[" + f + ":1:19]");
  console.error("Error occurred when checking code style in the above files.");
  process.exit(2);
}
const checked = files.length - (process.env.FAKE_FORMAT_SKIP ? 1 : 0);
if (bad.length) console.log("Format issues found in above " + bad.length + " files. Run without \`--check\` to fix.");
else console.log("All matched files use the correct format.");
console.log("Finished in 0ms on " + checked + " files using 1 threads.");
process.exit(bad.length ? 1 : 0);
`;

function fixture(context, { policy = {}, acceptance, extraFiles = {}, executables = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "axiom-run-node-policy-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "podman"), fakePodman);
  chmodSync(join(bin, "podman"), 0o755);
  mkdirSync(join(root, "deps/node_modules/oxfmt/bin"), { recursive: true });
  writeFileSync(join(root, "deps/node_modules/oxfmt/bin/oxfmt"), fakeFormatter);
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
        ...policy.runner,
      },
      ...Object.fromEntries(Object.entries(policy).filter(([key]) => key !== "runner")),
    }),
  );
  writeFileSync(
    join(policies, "T-1.acceptance.test.ts"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\n' +
      'import { double } from "../src/double.ts";\n' +
      'test("doubles", () => assert.equal(double(2), 4));\n' +
      'test("doubles zero", () => assert.equal(double(0), 0));\n' +
      (acceptance ?? ""),
  );
  const work = join(root, "work");
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src/double.ts"), "export const double = (n: number) => n * 2;\n");
  writeFileSync(
    join(work, "src/double.test.ts"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\n' +
      'import { double } from "./double.ts";\ntest("two", () => assert.equal(double(1), 2));\n',
  );
  for (const [name, content] of Object.entries(extraFiles))
    writeFileSync(join(work, name), content);
  for (const name of executables) chmodSync(join(work, name), 0o755);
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
          FAKE_DEPS: join(root, "deps"),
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

test("trusted dependency links, allowed node conditions and executable preserved files reach the container", (context) => {
  const { run } = fixture(context, {
    policy: {
      preservedPaths: ["run.sh"],
      acceptanceCount: 3,
      runner: { links: { node_modules: "/deps/node_modules" }, nodeArgs: ["--conditions=test"] },
    },
    extraFiles: { "run.sh": "#!/bin/sh\n" },
    executables: ["run.sh"],
    acceptance:
      'import { readlinkSync, statSync } from "node:fs";\n' +
      'test("trusted environment", () => {\n' +
      '  assert.equal(readlinkSync("node_modules"), "/deps/node_modules");\n' +
      '  assert.ok(process.execArgv.includes("--conditions=test"));\n' +
      '  assert.equal(statSync("run.sh").mode & 0o111, 0o111);\n' +
      "});\n",
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).protectedAcceptance, [true, true, true]);
});

test("an executable changeable file and an oversized changeable file are unusable, never a verdict", (context) => {
  const exec = fixture(context, { executables: ["src/double.ts"] });
  const execResult = exec.run();
  assert.equal(execResult.status, 2);
  assert.match(execResult.stderr, /regular file/);
  const big = fixture(context, { policy: { maxBytes: 8 } });
  const bigResult = big.run();
  assert.equal(bigResult.status, 2);
  assert.match(bigResult.stderr, /size limit/);
  assert.equal(bigResult.stdout, "");
});

const usesDouble =
  'import assert from "node:assert/strict";\nimport { test } from "node:test";\n' +
  'import { double } from "./double.ts";\n' +
  'test("existing caller: doubles three", () => assert.equal(double(3), 6));\n' +
  'test("existing caller: doubles four", () => assert.equal(double(4), 8));\n';
const otherCaller =
  'import assert from "node:assert/strict";\nimport { test } from "node:test";\n' +
  'import { double } from "./double.ts";\n' +
  'test("other caller: doubles one", () => assert.equal(double(1), 2));\n';
// The names of the top-level results of the unchanged regression files, as measured on main.
const mainNames = [
  "existing caller: doubles four",
  "existing caller: doubles three",
  "other caller: doubles one",
];
const regressionFixture = (context, double, runner = { regressionNames: mainNames }) =>
  fixture(context, {
    policy: {
      preservedPaths: ["src/uses-double.test.ts", "src/other.test.ts"],
      runner: { regressionTests: ["src/uses-double.test.ts", "src/other.test.ts"], ...runner },
    },
    extraFiles: {
      "src/uses-double.test.ts": usesDouble,
      "src/other.test.ts": otherCaller,
      ...(double && { "src/double.ts": double }),
    },
  });
const broken = "export const double = (n: number) => (n < 3 ? n * 2 : 0);\n";

test("protected regression tests run against the candidate and are part of the verdict", (context) => {
  const pass = regressionFixture(context).run();
  assert.equal(pass.status, 0, pass.stderr + pass.stdout);
  const report = JSON.parse(pass.stdout);
  assert.equal(report.regressionTestsPassed, true);
  assert.equal(report.regressionCases, 3);
  assert.deepEqual(report.regressionNames, mainNames);
  assert.equal(report.failure, undefined);

  // Acceptance (2, 0) and the candidate's own test (1) still pass; only the existing caller breaks.
  const failedRun = regressionFixture(context, broken).run();
  assert.equal(failedRun.status, 1, failedRun.stderr + failedRun.stdout);
  const failed = JSON.parse(failedRun.stdout);
  assert.deepEqual(failed.protectedAcceptance, [true, true]);
  assert.equal(failed.candidateTestsPassed, true);
  assert.equal(failed.regressionTestsPassed, false);
  assert.match(
    failed.failure.observed,
    /Regression: 2 failing tests in 2 protected regression test files/,
  );
  assert.match(failed.failure.observed, /existing caller: doubles three/);
});

test("a policy without regression tests reports none and keeps its verdict", (context) => {
  const result = fixture(context).run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).regressionTestsPassed, undefined);
});

test("a candidate that ends a protected regression file early fails on the expected names", (context) => {
  // Passes acceptance and its own test, breaks the existing caller, and exits with 0 as soon as it
  // is imported by that protected file, so the file reports "ok" without its tests.
  const evasive =
    'if (process.argv.some((a) => a.includes("uses-double"))) process.exit(0);\n' + broken;
  const result = regressionFixture(context, evasive).run();
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.protectedAcceptance, [true, true]);
  assert.equal(report.candidateTestsPassed, true);
  assert.equal(report.regressionTestsPassed, false);
  assert.match(report.failure.observed, /Regression: results differ from main/);
  assert.match(report.failure.observed, /missing: existing caller: doubles four/);
});

test("padding the count with tests registered by the candidate does not hide an early exit", (context) => {
  // The early exit turns two results into one file-level result; the candidate registers one test
  // when imported by the other protected file, so the count (3) matches main again.
  const compensating =
    'import { test } from "node:test";\n' +
    'if (process.argv.some((a) => a.includes("uses-double"))) process.exit(0);\n' +
    'if (process.argv.some((a) => a.includes("other.test"))) test("padding", () => {});\n' +
    broken;
  const result = regressionFixture(context, compensating).run();
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.regressionCases, 3);
  assert.equal(report.regressionTestsPassed, false);
  assert.match(report.failure.observed, /unexpected: .*padding/);
});

test("regression tests without expected names never pass, but report the observed names", (context) => {
  const result = regressionFixture(context, undefined, {}).run();
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.regressionTestsPassed, false);
  assert.deepEqual(report.regressionNames, mainNames);
  assert.match(report.failure.observed, /no expected regression test names/);
});

const formatPolicy = { preservedPaths: [".oxfmtrc.json"], runner: { formatCheck: true } };
const formatConfig = { ".oxfmtrc.json": "{}\n" };

test("with a format check, unformatted changeable files fail the verdict and are named", (context) => {
  const pass = fixture(context, { policy: formatPolicy, extraFiles: formatConfig }).run();
  assert.equal(pass.status, 0, pass.stderr + pass.stdout);
  const ok = JSON.parse(pass.stdout);
  assert.equal(ok.formatPassed, true);
  assert.equal(ok.failure, undefined);

  // Acceptance and the candidate's own test pass; only the formatting is wrong.
  const unformatted = fixture(context, {
    policy: formatPolicy,
    extraFiles: {
      ...formatConfig,
      "src/double.ts": "export const double = (n: number) => n * 2; // UNFORMATTED\n",
    },
  }).run();
  assert.equal(unformatted.status, 1, unformatted.stderr + unformatted.stdout);
  const report = JSON.parse(unformatted.stdout);
  assert.deepEqual(report.protectedAcceptance, [true, true]);
  assert.equal(report.candidateTestsPassed, true);
  assert.equal(report.formatPassed, false);
  assert.match(report.failure.expected, /formatted/);
  assert.match(report.failure.observed, /Format: 1 changeable file\(s\) not formatted/);
  assert.match(report.failure.observed, /- src\/double\.ts/);
  assert.doesNotMatch(report.failure.observed, /- src\/double\.test\.ts/);
});

test("a format check that reports nothing is unusable, never a verdict", (context) => {
  const result = fixture(context, { policy: formatPolicy, extraFiles: formatConfig }).run({
    FAKE_FORMAT_BROKEN: "1",
  });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /format check/);
});

test("a policy without a format check does not run the formatter", (context) => {
  const result = fixture(context, {
    extraFiles: { "src/double.ts": "export const double = (n: number) => n * 2; // UNFORMATTED\n" },
  }).run({ FAKE_FORMAT_BROKEN: "1" });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).formatPassed, undefined);
});

test("a changeable file the formatter cannot parse is a failed verdict naming it, never unusable", (context) => {
  // oxfmt exits 2 on a parse error; a candidate must not turn its own defect into an endless
  // unusable run (review of the format check).
  const result = fixture(context, {
    policy: formatPolicy,
    extraFiles: {
      ...formatConfig,
      "src/double.test.ts":
        'import assert from "node:assert/strict";\nimport { test } from "node:test";\n' +
        'import { double } from "./double.ts";\ntest("two", () => assert.equal(double(1), 2));\n// SYNTAX_ERROR\n',
    },
  }).run();
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.formatPassed, false);
  assert.match(report.failure.observed, /Format: 1 changeable file\(s\) not formatted/);
  assert.match(report.failure.observed, /- src\/double\.test\.ts/);
});

test("a format run that did not check every changeable file is unusable, never a pass", (context) => {
  const result = fixture(context, { policy: formatPolicy, extraFiles: formatConfig }).run({
    FAKE_FORMAT_SKIP: "1",
  });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /format check/);
});
