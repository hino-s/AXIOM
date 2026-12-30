import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { missingNames, passingNames, removedLines } from "./test-preservation.mjs";
import { containerDeadlineSeconds, verifierTimeouts } from "./time-budget.mjs";

const runner = fileURLToPath(new URL("./run-node-policy.mjs", import.meta.url));

// A stand-in for `podman run` that enforces what the real container needs: the verifier runs as
// UID 65534, so every staged directory must be world-searchable and every file world-readable.
// It then runs the requested node command in the staged directory.
const fakePodman = `#!/usr/bin/env node
const { lstatSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (process.env.FAKE_PODMAN_LOG) require("node:fs").appendFileSync(process.env.FAKE_PODMAN_LOG, JSON.stringify(args) + "\\n");
if(args[0]==="inspect") console.log("10.88.1.2");
if(args[0]==="exec" && process.env.FAKE_DB_DOWN) process.exit(1);
if(args[1]==="-d") process.exit(0);
if (args[0] !== "run") process.exit(0);
if(process.env.FAKE_MALFORMED && args.includes("-e")) {
 console.log(args.find(x=>x.startsWith("DB_PASS=")).slice(8),args.find(x=>x.startsWith("DB_HOST=")).slice(8));
 process.exit(0);
}
if (process.env.FAKE_PODMAN_BROKEN) process.exit(1);
// The container's own deadline (podman run --timeout) stopped it: measured on podman 5.8, the
// CLI exits 255 with whatever the container printed until then.
if (process.env.FAKE_PODMAN_DEADLINE) { process.stdout.write("TAP version 13\\nok 1 - doubles\\nok 2 - doubles zero\\n"); process.exit(255); }
const stage = args[args.indexOf("--volume") + 1].split(":")[0];
// A run on a stage without the acceptance test (the base tree) that produces nothing.
if (process.env.FAKE_PODMAN_BASE_BROKEN && !require("node:fs").existsSync(join(stage, ".acceptance"))) process.exit(1);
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

// `history`: later commits on top of the first (each a map of files to write); the candidate is the
// last commit. `policy` may be a function of the commit list (oldest first).
function fixture(
  context,
  { policy: policyOf = {}, acceptance, extraFiles = {}, executables = [], history = [] } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "axiom-run-node-policy-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "podman"), fakePodman);
  chmodSync(join(bin, "podman"), 0o755);
  // Docker only records its arguments and fails: the tests look at the command line alone.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"\nexit 1\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  mkdirSync(join(root, "deps/node_modules/oxfmt/bin"), { recursive: true });
  writeFileSync(join(root, "deps/node_modules/oxfmt/bin/oxfmt"), fakeFormatter);
  const policies = join(root, "policies");
  mkdirSync(policies);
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
  const commit = () => {
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  const shas = [commit()];
  for (const files of history) {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(work, name), content);
    git("add", ".");
    shas.push(commit());
  }
  const sha = shas.at(-1);
  const policy = typeof policyOf === "function" ? policyOf(shas) : policyOf;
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
  const run = (extraEnv = {}, expectedBase) => {
    const previous = process.umask(0o077);
    try {
      const args = [runner, work, sha, join(policies, "T-1.json")];
      return spawnSync(process.execPath, expectedBase ? [...args, expectedBase] : args, {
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
  return { run, shas };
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

// AXL-51 (journal event 888): the policy's names were measured on main M0; another ticket then
// merged into main (M1) and added tests to a protected regression file; the candidate was rebuilt
// on M1. The names the verifier expects must be those of the candidate's own base, measured from
// the base tree, never the candidate's.
const movedMain = {
  "src/other.test.ts":
    otherCaller + 'test("other caller: doubles two", () => assert.equal(double(2), 4));\n',
};
const movedNames = [...mainNames, "other caller: doubles two"].sort();
const movedBaseFixture = (context, double, runner = {}) =>
  fixture(context, {
    policy: (shas) => ({
      preservedPaths: ["src/uses-double.test.ts", "src/other.test.ts"],
      runner: {
        regressionTests: ["src/uses-double.test.ts", "src/other.test.ts"],
        regressionNames: mainNames,
        regressionNamesBase: shas[0],
        ...(typeof runner === "function" ? runner(shas) : runner),
      },
    }),
    extraFiles: { "src/uses-double.test.ts": usesDouble, "src/other.test.ts": otherCaller },
    history: [movedMain, { "src/double.ts": double }],
  });
const correct = "export const double = (n: number) => n + n;\n";

test("a candidate whose base moved after the policy was made is compared with its base's names", (context) => {
  const { run, shas } = movedBaseFixture(context, correct);
  const result = run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.regressionTestsPassed, true);
  assert.deepEqual(report.regressionNames, movedNames);
  // The report says where the expected names came from, for the merge gate to bind to its base.
  assert.equal(report.regressionBase, shas[1]);
  assert.deepEqual(report.regressionExpectedNames, movedNames);
  assert.equal(report.failure, undefined);
});

test("on a moved base, missing and unexpected names are still failures", (context) => {
  const evasive =
    'if (process.argv.some((a) => a.includes("uses-double"))) process.exit(0);\n' + broken;
  const early = JSON.parse(movedBaseFixture(context, evasive).run().stdout);
  assert.equal(early.regressionTestsPassed, false);
  assert.match(early.failure.observed, /Regression: results differ from main/);
  assert.match(early.failure.observed, /missing: existing caller: doubles four/);

  const padding =
    'import { test } from "node:test";\n' +
    'if (process.argv.some((a) => a.includes("other.test"))) test("padding", () => {});\n' +
    correct;
  const padded = JSON.parse(movedBaseFixture(context, padding).run().stdout);
  assert.equal(padded.regressionTestsPassed, false);
  assert.match(padded.failure.observed, /unexpected: padding/);

  const failing = JSON.parse(movedBaseFixture(context, broken).run().stdout);
  assert.equal(failing.regressionTestsPassed, false);
  assert.match(failing.failure.observed, /failing tests/);
});

test("on the policy's own base the policy's names are used and the base is not re-measured", (context) => {
  // The policy records the candidate's actual base, but its names lack the moved-main test: the
  // verifier must trust the policy here and fail, not quietly re-measure.
  const { run, shas } = movedBaseFixture(context, correct, (s) => ({ regressionNamesBase: s[1] }));
  const result = run();
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.regressionTestsPassed, false);
  assert.equal(report.regressionBase, shas[1]);
  assert.equal(report.regressionExpectedNames, undefined);
  assert.match(report.failure.observed, /unexpected: other caller: doubles two/);
});

test("a policy that does not record its base keeps comparing with the policy's names", (context) => {
  const { run } = movedBaseFixture(context, correct, { regressionNamesBase: undefined });
  const report = JSON.parse(run().stdout);
  assert.equal(report.regressionTestsPassed, false);
  assert.equal(report.regressionBase, undefined);
  assert.match(report.failure.observed, /results differ from main \(4 results, expected 3\)/);
});

test("a base run that reports nothing is unusable, never a verdict", (context) => {
  const result = movedBaseFixture(context, correct).run({ FAKE_PODMAN_BASE_BROKEN: "1" });
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /base regression run reported no results/);
});

// Security review of 875af3b: on a base where a protected file crashes, TAP reports only one
// file-level result named after the file. A candidate that exits early in that file's import path
// reports the same name as ok; taking a failing base run's names would let it pass.
test("a base run that fails is unusable, so an early exit cannot match a crashing base file", (context) => {
  const crashingBase =
    'if (process.argv.some((a) => a.includes("uses-double"))) throw new Error("base defect");\n' +
    "export const double = (n: number) => n * 2;\n";
  const evasive =
    'if (process.argv.some((a) => a.includes("uses-double"))) process.exit(0);\n' + broken;
  const { run } = fixture(context, {
    policy: (shas) => ({
      preservedPaths: ["src/uses-double.test.ts", "src/other.test.ts"],
      runner: {
        regressionTests: ["src/uses-double.test.ts", "src/other.test.ts"],
        regressionNames: mainNames,
        regressionNamesBase: shas[0],
      },
    }),
    extraFiles: { "src/uses-double.test.ts": usesDouble, "src/other.test.ts": otherCaller },
    history: [{ ...movedMain, "src/double.ts": crashingBase }, { "src/double.ts": evasive }],
  });
  const result = run();
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.equal(result.stdout, "", "no report means no receipt can be published");
  assert.match(result.stderr, /base regression run did not pass/);
});

test("a measured base is reported as passed", (context) => {
  const report = JSON.parse(movedBaseFixture(context, correct).run().stdout);
  assert.equal(report.regressionBasePassed, true);
  const own = movedBaseFixture(context, correct, (s) => ({ regressionNamesBase: s[1] })).run();
  assert.equal(JSON.parse(own.stdout).regressionBasePassed, undefined, "not measured");
});

test("with the trusted target head given, a candidate on another parent is never measured", (context) => {
  // A candidate could put its own commit under itself so that its "base" reports its names; the
  // job passes the target head it read from GitLab, and the verifier refuses any other parent.
  const { run, shas } = movedBaseFixture(context, correct);
  const refused = run({}, shas[0]);
  assert.equal(refused.status, 2, refused.stderr + refused.stdout);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /parent is not the expected base/);
  const accepted = run({}, shas[1]);
  assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
  assert.equal(JSON.parse(accepted.stdout).regressionBase, shas[1]);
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

// Orphaned verifier containers (design B): podman puts conmon in its own libpod-conmon scope, so a
// container whose runner died (job kill, unit stop, OOM) kept running with no time limit. Each run
// now carries its own deadline, enforced by conmon, a little after the runner's own timeout.
test("every podman run carries its own deadline after the runner's timeout", (context) => {
  const { run } = fixture(context);
  const log = join(mkdtempSync(join(tmpdir(), "axiom-podman-log-")), "args.jsonl");
  context.after(() => rmSync(dirname(log), { recursive: true, force: true }));
  const result = run({ FAKE_PODMAN_LOG: log });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const calls = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const runs = calls.filter((args) => args[0] === "run");
  assert.equal(runs.length, 2);
  const deadlines = runs.map((args) => {
    const at = args.indexOf("--timeout");
    assert.ok(
      at > 0 && at < args.indexOf(args.find((a) => a.includes("@sha256:"))),
      args.join(" "),
    );
    return args[at + 1];
  });
  // Acceptance, then the candidate's own tests.
  assert.deepEqual(deadlines, [
    String(containerDeadlineSeconds(verifierTimeouts.acceptance)),
    String(containerDeadlineSeconds(verifierTimeouts.candidateTests)),
  ]);
  assert.deepEqual(deadlines, ["125", "95"]);
});

test("a container is removed with SIGKILL at once, not after podman's 10 s stop wait", (context) => {
  // Measured: `podman rm -f` on a container whose PID 1 ignores SIGTERM takes 10.2 s, longer than
  // its 10 s removal timeout, and left the container "Stopping" (3 of 3); `-t 0` took 0.2 s.
  const { run } = fixture(context);
  const log = join(mkdtempSync(join(tmpdir(), "axiom-podman-log-")), "args.jsonl");
  context.after(() => rmSync(dirname(log), { recursive: true, force: true }));
  assert.equal(run({ FAKE_PODMAN_LOG: log }).status, 0);
  const calls = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const names = calls.filter((a) => a[0] === "run").map((a) => a[a.indexOf("--name") + 1]);
  const removals = calls.filter((a) => a[0] === "rm");
  assert.deepEqual(
    removals,
    names.map((name) => ["rm", "-f", "-t", "0", name]),
  );
});

test("docker runs keep their command line (no podman-only deadline or stop flags)", (context) => {
  const { run } = fixture(context);
  const log = join(mkdtempSync(join(tmpdir(), "axiom-docker-log-")), "args.log");
  context.after(() => rmSync(dirname(log), { recursive: true, force: true }));
  const result = run({ AXIOM_CONTAINER_CLI: "docker", FAKE_DOCKER_LOG: log });
  assert.equal(result.status, 2);
  const lines = readFileSync(log, "utf8").trim().split("\n");
  assert.ok(lines.some((line) => line.startsWith("run --rm --name axiom-verification-")));
  assert.ok(lines.every((line) => !line.includes("--timeout") && !line.includes(" -t 0")));
  assert.ok(lines.some((line) => /^rm -f axiom-verification-\S+$/.test(line)));
});

test("a run its container deadline stopped is unusable, never a pass, even with passing output", (context) => {
  // A deadline stop exits 255 after a partial run; the results printed so far must not count.
  const result = fixture(context).run({ FAKE_PODMAN_DEADLINE: "1" });
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Isolated node command failed/);
});

const testPath = "src/double.test.ts";
const header = 'import { describe, test } from "node:test";\n';
const suite =
  header +
  'const lookup = () => 1;\ndescribe("status", () => {\n  test("reply", () => lookup());\n});\n';
function preservation(context, after, { before = suite, edits = [] } = {}) {
  return fixture(context, {
    extraFiles: { [testPath]: before },
    history: [{ [testPath]: after }],
    policy: { runner: { candidateTestEdits: edits } },
  }).run();
}
test("a shared helper rewrite fails despite identical passing names", (context) => {
  const result = preservation(context, suite.replace("=> 1", "=> 2"));
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.candidateTestsPassed, true);
  assert.deepEqual(report.testPreservation, {
    passed: false,
    files: [{ path: testPath, removedLines: 1, missingNames: [] }],
  });
  assert.match(report.failure.observed, /1 removed line/);
});
test("deleting a nested test fails both checks", (context) => {
  const result = preservation(context, suite.replace(/  test.*\n/, ""));
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.testPreservation.files[0], {
    path: testPath,
    removedLines: 1,
    missingNames: ["status > reply"],
  });
  assert.match(report.failure.observed, /missing or failing: status > reply/);
});
for (const [label, before, after] of [
  ["pure addition", suite, suite + 'test("extra",()=>{});\n'],
  ["named import addition", suite, suite.replace("{ describe", "{ afterEach, describe")],
  [
    "multiline import addition",
    suite.replace("{ describe, test }", "{\n describe,\n test,\n}"),
    suite.replace("{ describe, test }", "{\n afterEach, describe,\n test,\n}"),
  ],
])
  test(label + " preserves existing tests", (context) => {
    const result = preservation(context, after, { before });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(JSON.parse(result.stdout).testPreservation.passed, true);
  });
test("path exemption still checks names unless explicitly listed", (context) => {
  for (const names of [undefined, ["status > reply"]]) {
    const result = preservation(context, suite.replace('"reply"', '"changed"'), {
      edits: [{ path: testPath, names }],
    });
    assert.equal(result.status, names ? 0 : 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).testPreservation.files[0].removedLines, 0);
  }
});
test("failing parent candidate suite is unusable", (context) => {
  const result = preservation(context, suite, {
    before: suite.replace("lookup());", "{throw Error()});"),
  });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /base candidate test run did not pass/);
});
test("new test files do not supply missing names for existing files", (context) => {
  const fresh = "src/new.test.ts";
  for (const rename of [false, true]) {
    const result = fixture(context, {
      extraFiles: { [testPath]: suite },
      history: [{ [fresh]: suite, [testPath]: rename ? suite.replace("reply", "other") : suite }],
      policy: {
        paths: ["src/double.ts", testPath, fresh],
        runner: { candidateTests: [testPath, fresh] },
      },
    }).run();
    assert.equal(result.status, rename ? 1 : 0, result.stderr + result.stdout);
    assert.deepEqual(
      JSON.parse(result.stdout).testPreservation.files.map((f) => f.path),
      [testPath],
    );
  }
});

test("line preservation counts repeated lines and rejects changed imports", () => {
  assert.equal(removedLines("a\nb\na\n", "a\na\nb\n"), 1);
  assert.equal(removedLines(suite, suite.replace("describe,", "afterEach,")), 1);
  assert.equal(removedLines(header, header.replace("node:test", "other")), 1);
  assert.equal(
    removedLines(header, 'import {\n  describe,\n  test,\n  afterEach,\n} from "node:test";\n'),
    0,
  );
  assert.equal(removedLines(suite, suite.replace("=> 1", "=> 2")), 1);
});

test("TAP preservation counts repeated nested successes and excludes skips, todos and failures", () => {
  const tap = `# Subtest: suite
    # Subtest: group
        ok 1 - reply
        ok 2 - reply
        ok 3 - skipped # SKIP
        not ok 4 - failed
        ok 5 - pending # TODO
    ok 1 - group
ok 1 - suite`;
  const name = "suite > group > reply";
  const actual = passingNames(tap).names;
  assert.deepEqual(actual, [name, name, "suite > group", "suite"]);
  assert.deepEqual(missingNames([name, name, name, "ignored"], actual, ["ignored"]), [name]);
  assert.equal(missingNames(Array(20).fill(name), actual).length, 10);
  assert.equal(passingNames("TAP version 13\n1..0").results, 0);
});

const mysql = {
  image: "mysql@sha256:" + "a".repeat(64),
  env: {
    host: "DB_HOST",
    port: "DB_PORT",
    password: "DB_PASS",
    database: "DB_NAME",
    user: "DB_USER",
  },
};
function recordRuns(t, options, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "db-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  const result = fixture(t, options).run({ FAKE_PODMAN_LOG: log, ...env });
  return {
    result,
    calls: readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  };
}
const flag = (args, key) => args[args.indexOf(key) + 1];
const restrictions = [
  "--read-only",
  "--tmpfs",
  "/tmp:rw,size=16m",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--user",
  "65534:65534",
  "--pids-limit",
  "64",
  "--memory",
  "512m",
];
test("ordinary podman runs preserve argv", (t) => {
  const { calls } = recordRuns(t, {});
  assert.equal(calls.length, 4);
  for (const [i, file] of [".acceptance/T-1.acceptance.test.ts", "src/double.test.ts"].entries()) {
    const args = calls[i * 2],
      name = flag(args, "--name");
    assert.deepEqual(args, [
      "run",
      "--rm",
      "--name",
      name,
      "--timeout",
      i ? "95" : "125",
      "--network",
      "none",
      ...restrictions,
      ...(args.includes("--cpus") ? ["--cpus", "1"] : []),
      "--env",
      "HOME=/tmp",
      "--env",
      "NO_COLOR=1",
      "--volume",
      flag(args, "--volume"),
      "--workdir",
      "/trial",
      "docker.io/library/node:24@sha256:" + "0".repeat(64),
      "node",
      "--test",
      "--test-reporter=tap",
      file,
    ]);
    assert.deepEqual(calls[i * 2 + 1], ["rm", "-f", "-t", "0", name]);
  }
});
test("mysql isolates acceptance, candidate and base and cleans up after failed tests", (t) => {
  const { calls, result } = recordRuns(t, {
    policy: { runner: { mysql } },
    history: [{ "src/double.ts": "export const double = () => 0;" }],
  });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).database, { image: mysql.image });
  const nodes = calls.filter((a) => a.includes("node"));
  assert.equal(nodes.length, 3);
  assert.equal(new Set(nodes.map((a) => flag(a, "--network"))).size, 3);
  const secrets = new Set();
  for (const node of nodes) {
    const net = flag(node, "--network"),
      db = flag(node, "--name") + "-db";
    const related = calls.filter((a) => a.includes(net) || a.includes(db));
    const [create, start, inspect, ping] = related;
    assert.deepEqual(create, ["network", "create", "--internal", "--disable-dns", net]);
    const root = start.find((x) => x.startsWith("MYSQL_ROOT_PASSWORD=")),
      pass = start.find((x) => x.startsWith("MYSQL_PASSWORD="));
    for (const entry of [root, pass]) {
      const value = entry.split("=")[1];
      assert.match(value, /^[\w-]{24,}$/);
      secrets.add(value);
      assert.ok(!result.stdout.includes(value));
    }
    assert.deepEqual(start, [
      "run",
      "-d",
      "--rm",
      "--name",
      db,
      "--network",
      net,
      "--timeout",
      node.includes("125") ? "170" : "140",
      "--read-only",
      "--tmpfs",
      "/var/lib/mysql:rw,size=512m,mode=1777",
      "--tmpfs",
      "/var/run/mysqld:rw,size=1m,mode=1777",
      "--tmpfs",
      "/tmp:rw,size=64m,mode=1777",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "999:999",
      "--pids-limit",
      "256",
      "--memory",
      "768m",
      "-e",
      root,
      "-e",
      "MYSQL_DATABASE=verify",
      "-e",
      "MYSQL_USER=verify",
      "-e",
      pass,
      mysql.image,
      "--innodb-buffer-pool-size=64M",
    ]);
    assert.equal(inspect[0], "inspect");
    assert.deepEqual(ping, [
      "exec",
      db,
      "mysqladmin",
      "--protocol=tcp",
      "-h127.0.0.1",
      "-uverify",
      "-p" + pass.split("=")[1],
      "ping",
    ]);
    const offset = node.indexOf("--read-only");
    assert.deepEqual(node.slice(offset, offset + restrictions.length), restrictions);
    for (const value of [
      "DB_HOST=10.88.1.2",
      "DB_PORT=3306",
      "DB_NAME=verify",
      "DB_USER=verify",
      "DB_PASS=" + pass.split("=")[1],
    ])
      assert.equal(node[node.indexOf(value) - 1], "--env");
    assert.deepEqual(related.slice(-2), [
      ["rm", "-f", "-t", "0", db],
      ["network", "rm", "-f", net],
    ]);
  }
  assert.equal(secrets.size, 6);
});
test("mysql refuses docker", (t) =>
  assert.equal(
    fixture(t, { policy: { runner: { mysql } } }).run({ AXIOM_CONTAINER_CLI: "docker" }).status,
    2,
  ));
test("mysql readiness timeout is unusable", (t) => {
  const { calls, result } = recordRuns(t, { policy: { runner: { mysql } } }, { FAKE_DB_DOWN: "1" });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.ok(calls.filter((a) => a[0] === "exec").length > 1);
  assert.ok(!calls.some((a) => a.includes("node")));
  assert.deepEqual(calls.at(-1).slice(0, 3), ["network", "rm", "-f"]);
});

test("ordinary docker runs preserve argv", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "docker-argv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  fixture(t).run({ AXIOM_CONTAINER_CLI: "docker", FAKE_DOCKER_LOG: log });
  const [run, remove] = readFileSync(log, "utf8").trim().split("\n");
  const args = run.split(" ");
  const name = flag(args, "--name");
  assert.deepEqual(args, [
    "run",
    "--rm",
    "--name",
    name,
    "--network",
    "none",
    ...restrictions,
    "--cpus",
    "1",
    "--env",
    "HOME=/tmp",
    "--env",
    "NO_COLOR=1",
    "--mount",
    flag(args, "--mount"),
    "--workdir",
    "/trial",
    "docker.io/library/node:24@sha256:" + "0".repeat(64),
    "node",
    "--test",
    "--test-reporter=tap",
    ".acceptance/T-1.acceptance.test.ts",
  ]);
  assert.equal(remove, "rm -f " + name);
});

test("mysql refuses docker explicitly", (t) => {
  const result = fixture(t, { policy: { runner: { mysql } } }).run({
    AXIOM_CONTAINER_CLI: "docker",
  });
  assert.equal(result.stderr.trim(), "runner.mysql requires podman");
});
test("mysql cleans up after a broken node run", (t) => {
  const { calls, result } = recordRuns(
    t,
    { policy: { runner: { mysql } } },
    { FAKE_PODMAN_BROKEN: "1" },
  );
  assert.equal(result.status, 2);
  const name = flag(
    calls.find((a) => a.includes("node")),
    "--name",
  );
  assert.deepEqual(calls.slice(-3), [
    ["rm", "-f", "-t", "0", name],
    ["rm", "-f", "-t", "0", name + "-db"],
    ["network", "rm", "-f", name + "-net"],
  ]);
});
test("mysql malformed candidate streams disclose no credentials", (t) => {
  const candidateTests = ["src/double.test.ts", "src/other.test.ts"];
  const { calls, result } = recordRuns(
    t,
    {
      policy: { paths: ["src/double.ts", ...candidateTests], runner: { mysql, candidateTests } },
      extraFiles: { "src/other.test.ts": "export {};" },
    },
    { FAKE_MALFORMED: "1" },
  );
  assert.equal(result.status, 2);
  const secrets = calls
    .flat()
    .filter((x) => /^MYSQL_(ROOT_)?PASSWORD=/.test(x))
    .map((x) => x.split("=")[1]);
  assert.equal(secrets.length, 4);
  for (const output of [result.stdout, result.stderr])
    for (const secret of [...secrets, "10.88.1.2"]) assert.ok(!output.includes(secret));
  assert.equal(result.stderr.trim(), "Malformed candidate test stream");
});
test("mysql preserves longer addresses in acceptance names", (t) => {
  const { result } = recordRuns(t, {
    policy: { runner: { mysql }, acceptanceCount: 3 },
    acceptance: 'test("10.88.1.2 10.88.1.25 110.88.1.2 10.88.1.2.3",()=>assert.fail());',
  });
  assert.match(result.stdout, /\[redacted\] 10\.88\.1\.25 110\.88\.1\.2 10\.88\.1\.2\.3/);
});
test("mysql starts both candidate databases before either node run", (t) => {
  const { calls } = recordRuns(t, {
    policy: { runner: { mysql } },
    history: [{ "src/double.ts": "export const double = () => 0;" }],
  });
  const nodes = calls.filter((a) => a.includes("node"));
  assert.equal(nodes.length, 3);
  assert.equal(calls.slice(0, calls.indexOf(nodes[1])).filter((a) => a[0] === "exec").length, 3);
  for (const node of nodes) {
    const db = calls.find((a) => a.includes(flag(node, "--name") + "-db") && a[0] === "run");
    assert.equal(db.includes("--cpus"), node.includes("--cpus"));
  }
});
