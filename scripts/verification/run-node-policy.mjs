import { promisify } from "node:util";
import { missingNames, passingNames, removedLines } from "./test-preservation.mjs";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { loadPolicy } from "./policy.mjs";
import { containerDeadlineSeconds, verifierTimeouts } from "./time-budget.mjs";

// Independent verification for `node-test` policies. The candidate's files are read from Git
// objects, staged with the verifier's protected acceptance test, and executed in a container
// without capabilities or writable root. Network access is limited to an optional MySQL sidecar. Prints one JSON report.
// Exit 0: passed. Exit 1: behavior or candidate test failure (report printed). Exit 2: unusable.
// EXPECTED_BASE (optional, the target head the caller read from GitLab): the candidate's parent
// must be this commit; the verification job always passes it.
const [repository, sha, policyFile, expectedBase] = process.argv.slice(2);
if (
  !repository ||
  !/^[0-9a-f]{40}$/.test(sha ?? "") ||
  !policyFile ||
  (expectedBase !== undefined && !/^[0-9a-f]{40}$/.test(expectedBase))
) {
  console.error(
    "Usage: node scripts/verification/run-node-policy.mjs REPOSITORY COMMIT POLICY [EXPECTED_BASE]",
  );
  process.exit(2);
}

const policy = loadPolicy(policyFile);
if (!policy.runner) {
  console.error("The policy has no node-test runner");
  process.exit(2);
}
// Preserved files are fixed by the policy and may be large (AXIOM itself tracks a 30 MB video);
// the candidate's changeable files are bounded separately by policy.maxBytes.
const git = (args) =>
  execFileSync("git", ["-C", repository, ...args], { maxBuffer: 64 * 1024 * 1024 });
if (
  git(["rev-parse", `${sha}^{commit}`])
    .toString()
    .trim() !== sha
) {
  console.error("Expected the full commit identity");
  process.exit(2);
}

const cli = process.env.AXIOM_CONTAINER_CLI ?? "podman";
if (!["podman", "docker"].includes(cli)) throw new Error("Unsupported container CLI");
const { mysql } = policy.runner;
if (mysql && cli !== "podman") {
  console.error("runner.mysql requires podman");
  process.exit(2);
}
const stage = mkdtempSync(join(process.env.AXIOM_VERIFY_STAGE_ROOT ?? tmpdir(), "axiom-verify-"));
// Rootless Podman can apply a CPU quota only when systemd delegates the cpu controller. Wall-clock
// timeouts still bound every run when it does not.
function cpuControllerAvailable() {
  if (cli === "docker") return true;
  const uid = process.getuid?.();
  try {
    const path = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers`;
    return readFileSync(path, "utf8").split(/\s+/).includes("cpu");
  } catch {
    return false;
  }
}
const cpuLimit = cpuControllerAvailable() ? ["--cpus", "1"] : [];
const limit = (text, size = 900) => (text.length > size ? text.slice(0, size - 1) + "…" : text);

// `directory` is the staged tree mounted at /trial (the candidate's, or the base's). Every call
// names its timeout from time-budget.mjs, which keeps their sum under the runner timeout.
// Podman runs also get their own deadline (`--timeout`, enforced by conmon outside this process
// tree), so a container never outlives a runner that was killed; the removal skips podman's 10 s
// SIGTERM wait, which PID-1 node ignores and which exceeded the removal timeout.
const runCommand = promisify(execFile);
async function remove(args) {
  try {
    await runCommand(cli, args, { stdio: "ignore", timeout: verifierTimeouts.containerRemoval });
  } catch {
    /* Best effort, including resources already removed by --rm. */
  }
}

// TAP names and diagnostics can echo connection details. Redact only for display,
// after comparing the original candidate and base test names.
const databaseValues = new Set();
function redactDatabaseValues(text) {
  for (const value of databaseValues) {
    const pattern = isIPv4(value)
      ? new RegExp(`(?<!\\d|\\d\\.)${value.replaceAll(".", "\\.")}(?!\\d|\\.\\d)`, "g")
      : value;
    text = text.replaceAll(pattern, "[redacted]");
  }
  return text;
}

async function startDatabase(network, db, timeout) {
  const startup = verifierTimeouts.databaseStartup;
  const end = performance.now() + startup;
  function command(args) {
    const remaining = Math.floor(end - performance.now());
    if (remaining <= 0) throw new Error("Database startup timed out");
    return runCommand(cli, args, { timeout: remaining, killSignal: "SIGKILL" });
  }
  const password = randomBytes(24).toString("base64url");
  const root = randomBytes(24).toString("base64url");
  databaseValues.add(root);
  databaseValues.add(password);
  await command(["network", "create", "--internal", "--disable-dns", network]);
  await command([
    "run",
    "-d",
    "--rm",
    "--name",
    db,
    "--network",
    network,
    "--timeout",
    String(containerDeadlineSeconds(startup + timeout)),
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
    ...cpuLimit,
    "-e",
    "MYSQL_ROOT_PASSWORD=" + root,
    "-e",
    "MYSQL_DATABASE=verify",
    "-e",
    "MYSQL_USER=verify",
    "-e",
    "MYSQL_PASSWORD=" + password,
    mysql.image,
    "--innodb-buffer-pool-size=64M",
  ]);
  const { stdout } = await command([
    "inspect",
    db,
    "--format",
    '{{(index .NetworkSettings.Networks "' + network + '").IPAddress}}',
  ]);
  const host = stdout.trim();
  if (!isIPv4(host)) throw new Error("Invalid database address");
  databaseValues.add(host);
  while (true) {
    try {
      await command([
        "exec",
        db,
        "mysqladmin",
        "--protocol=tcp",
        "-h127.0.0.1",
        "-uverify",
        "-p" + password,
        "ping",
      ]);
      break;
    } catch (error) {
      const remaining = end - performance.now();
      if (error.code !== 1 || remaining <= 0) throw error;
      await delay(Math.min(500, remaining));
    }
  }

  const values = { host, port: "3306", user: "verify", password, database: "verify" };
  return Object.entries(mysql.env).flatMap(([key, name]) => ["--env", name + "=" + values[key]]);
}

async function execute(args, timeout, directory = stage, pair) {
  const name = `axiom-verification-${randomUUID()}`;
  const network = mysql ? name + "-net" : "none";
  const db = name + "-db";
  try {
    let env = [];
    if (mysql) {
      try {
        env = await startDatabase(network, db, timeout);
      } catch {
        pair?.ready.resolve(false);
        // execFile errors include the command line and database credentials.
        throw new Error("MySQL startup failed");
      }
    }
    if (pair) {
      if (++pair.count === 2) pair.ready.resolve(true);
      if (!(await pair.ready.promise)) throw new Error("MySQL startup failed");
    }
    return await runNode(args, timeout, directory, name, network, env);
  } finally {
    await remove(["rm", "-f", ...(cli === "podman" ? ["-t", "0"] : []), name]);
    if (mysql) {
      await remove(["rm", "-f", "-t", "0", db]);
      await remove(["network", "rm", "-f", network]);
    }
  }
}

async function runNode(args, timeout, directory, name, network, env) {
  const mount =
    cli === "podman"
      ? ["--volume", `${directory}:/trial:ro,Z`]
      : ["--mount", `type=bind,source=${directory},target=/trial,readonly`];
  const deadline = cli === "podman" ? ["--timeout", String(containerDeadlineSeconds(timeout))] : [];
  try {
    const { stdout } = await runCommand(
      cli,
      [
        "run",
        "--rm",
        "--name",
        name,
        ...deadline,
        "--network",
        network,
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
        ...cpuLimit,
        "--env",
        "HOME=/tmp",
        "--env",
        "NO_COLOR=1",
        ...env,
        ...mount,
        "--workdir",
        "/trial",
        policy.runner.image,
        "node",
        ...args,
      ],
      {
        encoding: "utf8",
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return { status: 0, stdout };
  } catch (error) {
    if (!error.killed && Number.isInteger(error.code) && error.code > 0 && error.code < 125)
      return {
        status: error.code,
        stdout: String(error.stdout ?? ""),
        stderr: String(error.stderr ?? ""),
      };
    throw new Error("Isolated node command failed");
  }
}

// Reads the top-level results of a TAP stream produced by `node --test --test-reporter=tap`.
function topLevelResults(tap) {
  const results = [];
  const lines = tap.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = /^(not ok|ok) \d+ - (.*)$/.exec(lines[i]);
    if (!match) continue;
    const passed = match[1] === "ok" && !/# (SKIP|TODO)\b/.test(match[2]);
    const detail = [];
    if (!passed) {
      for (let j = i + 1; j < lines.length && /^ {2}/.test(lines[j]); j++) {
        const field = /^ {2}(error|expected|actual): ?(.*)$/.exec(lines[j]);
        if (field) detail.push(`${field[1]}: ${field[2] || lines[j + 1]?.trim() || ""}`);
      }
    }
    results.push({ name: match[2].replace(/ # (SKIP|TODO).*$/, ""), passed, detail });
  }
  return results;
}

// Stages the policy's files of `commit` into `root` (created by the caller), with modes the
// container user can read, and the trusted dependency links. Returns the changeable files' sha256.
function stageTree(commit, root, { candidate }) {
  // The container runs as UID 65534, so staged files must be world-readable whatever the
  // caller's umask is (the Watcher unit runs with UMask=0077); set modes explicitly.
  chmodSync(root, 0o755);
  const stagedDirectory = (path) => {
    mkdirSync(path, { recursive: true });
    for (let directory = path; directory.startsWith(root); directory = dirname(directory)) {
      chmodSync(directory, 0o755);
      if (directory === root) break;
    }
  };
  const blobs = {};
  for (const path of [...policy.paths, ...policy.preservedPaths]) {
    const entry = git(["ls-tree", commit, "--", path]).toString();
    if (!candidate && !entry && policy.paths.includes(path)) continue;
    // Changeable files must be plain files; preserved files may also be executable (the merge
    // gate checks their mode and content are unchanged).
    const mode = policy.paths.includes(path)
      ? /^(100644) blob [0-9a-f]{40}\t/
      : /^(100644|100755) blob [0-9a-f]{40}\t/;
    const match = mode.exec(entry);
    if (!match) throw new Error("Expected a regular file");
    stagedDirectory(join(root, dirname(path)));
    const bytes = git(["show", `${commit}:${path}`]);
    if (candidate && policy.paths.includes(path) && bytes.length > policy.maxBytes)
      throw new Error("A changeable file exceeds the policy size limit");
    writeFileSync(join(root, path), bytes);
    chmodSync(join(root, path), match[1] === "100755" ? 0o755 : 0o644);
    if (policy.paths.includes(path)) blobs[path] = createHash("sha256").update(bytes).digest("hex");
  }
  // Trusted dependency links into the pinned image (dangling on the host). Created by the verifier
  // after staging; the policy guarantees they cover no staged file, and the stage is mounted
  // read-only, so candidate code cannot redirect them.
  for (const [from, to] of Object.entries(policy.runner.links)) {
    stagedDirectory(join(root, dirname(from)));
    symlinkSync(to, join(root, from));
  }
  return { blobs, stagedDirectory };
}

let baseStage;
try {
  // The gate merges only a single commit on the target head, so the candidate's base is its
  // parent; the caller's target head, when given, must be that parent.
  const parents = git(["rev-list", "--parents", "-n", "1", sha]).toString().trim().split(" ");
  const base = parents.length === 2 ? parents[1] : undefined;
  if (expectedBase !== undefined && base !== expectedBase)
    throw new Error("The candidate's parent is not the expected base");
  if (parents.length > 2) throw new Error("The candidate has no single parent to measure");
  let baseBlobs;
  function ensureBase() {
    if (baseStage) return;
    baseStage = mkdtempSync(join(process.env.AXIOM_VERIFY_STAGE_ROOT ?? tmpdir(), "axiom-base-"));
    baseBlobs = stageTree(base, baseStage, { candidate: false }).blobs;
  }
  const { blobs, stagedDirectory } = stageTree(sha, stage, { candidate: true });
  const acceptanceName = ".acceptance/" + basename(policy.runner.acceptance);
  stagedDirectory(join(stage, ".acceptance"));
  copyFileSync(policy.runner.acceptance, join(stage, acceptanceName));
  chmodSync(join(stage, acceptanceName), 0o644);
  const nodeArgs = policy.runner.nodeArgs;

  const acceptanceRun = await execute(
    [...nodeArgs, "--test", "--test-reporter=tap", acceptanceName],
    verifierTimeouts.acceptance,
  );
  const cases = topLevelResults(redactDatabaseValues(acceptanceRun.stdout));
  // The acceptance file always holds at least one case, and even a candidate that fails to load
  // is reported as a failing file. No TAP result at all means the runner itself did not work;
  // that must never become a verdict about the candidate.
  if (cases.length === 0) throw new Error("The acceptance run reported no results");
  const protectedAcceptance = cases.map(({ passed }) => passed);
  // Protected regression tests (preserved files, so unchanged by the candidate), one file at a
  // time to stay within the container's process limit. Like the acceptance run, a run without
  // any result is unusable, never a verdict.
  const regressionTests = policy.runner.regressionTests;
  let regression;
  if (regressionTests.length) {
    const regressionArgs = [
      ...nodeArgs,
      "--test",
      "--test-reporter=tap",
      "--test-concurrency=1",
      ...regressionTests,
    ];
    // Whether main's names must be measured on the candidate's base (see below). The two
    // regression runs then get a shorter timeout each, so that every run fits the job's runner
    // timeout (time-budget.mjs).
    const measureBase =
      policy.runner.regressionNames !== undefined &&
      policy.runner.regressionNamesBase !== undefined &&
      base !== policy.runner.regressionNamesBase;
    const regressionTimeout = measureBase
      ? verifierTimeouts.measuredRegression
      : verifierTimeouts.regression;
    const run = await execute(regressionArgs, regressionTimeout);
    const results = topLevelResults(run.stdout);
    if (results.length === 0) throw new Error("The regression run reported no results");
    // Main's names: the policy's, measured on the commit it records. When the candidate sits on
    // another base (main moved while the ticket was in flight), the same protected files are run
    // on the base's own tree, staged separately from the candidate's (the candidate's preserved
    // files equal the base's, which the merge gate checks), and those names are expected instead.
    // The base is never the candidate's: the gate merges only onto a parent equal to its target
    // head and requires the report to name exactly that base.
    // Only a base run in which every protected file ran and passed may define the names: when a
    // file crashes or exits early, TAP reports one file-level result named after the file, and a
    // candidate exiting early in that file's import path reports the same name as ok. A failing
    // base is main's state, not the candidate's doing, so it is unusable, never a verdict.
    const namesBase = policy.runner.regressionNamesBase;
    let expected = policy.runner.regressionNames;
    let measured;
    if (measureBase) {
      if (base === undefined) throw new Error("The candidate has no single parent to measure");
      ensureBase();
      const baseRun = await execute(regressionArgs, regressionTimeout, baseStage);
      const baseResults = topLevelResults(baseRun.stdout);
      if (baseResults.length === 0) throw new Error("The base regression run reported no results");
      if (baseRun.status !== 0 || baseResults.some((result) => !result.passed))
        throw new Error(
          `The base regression run did not pass on ${base} (exit ${baseRun.status}, ` +
            `${baseResults.filter((result) => !result.passed).length} failed results)`,
        );
      measured = baseResults.map(({ name }) => name).sort();
      expected = measured;
    }
    const failedResults = results.filter((r) => !r.passed);
    const names = results.map(({ name }) => name).sort();
    // Multiset difference against main's names (both sorted).
    const difference = (from, other) => {
      const rest = [...other];
      return from.filter((name) => {
        const at = rest.indexOf(name);
        if (at < 0) return true;
        rest.splice(at, 1);
        return false;
      });
    };
    const missing = expected ? difference(expected, names) : [];
    const unexpected = expected ? difference(names, expected) : [];
    const sameNames = expected !== undefined && !missing.length && !unexpected.length;
    regression = {
      passed: run.status === 0 && sameNames && failedResults.length === 0,
      cases: results.length,
      names,
      failed: failedResults,
      // Which commit's names were expected (only for policies that record one).
      base:
        namesBase === undefined || expected === undefined ? undefined : measured ? base : namesBase,
      measured,
      problem:
        expected === undefined
          ? "no expected regression test names in the policy"
          : sameNames
            ? undefined
            : [
                `Regression: results differ from main${measured ? ` at ${base.slice(0, 12)}` : ""} ` +
                  `(${results.length} results, expected ${expected.length})`,
                ...missing.slice(0, 3).map((name) => `- missing: ${name}`),
                ...unexpected.slice(0, 3).map((name) => `- unexpected: ${name}`),
              ].join("\n"),
    };
  }
  const paths = policy.runner.candidateTests;
  if (base && (baseStage || paths.some((path) => git(["ls-tree", base, "--", path]).length)))
    ensureBase();
  const existing = paths.filter(
    (path) => baseStage && (Object.hasOwn(baseBlobs, path) || policy.preservedPaths.includes(path)),
  );
  // Node TAP does not identify the source file. For multiple files, frame each
  // independent TAP stream inside one container, under one overall deadline.
  // Both databases must be ready before candidate code can consume CPU.
  const pair = mysql && existing.length ? { count: 0, ready: Promise.withResolvers() } : undefined;
  async function candidateRun(files, timeout, directory) {
    const args = [...nodeArgs, "--test", "--test-reporter=tap"];
    if (files.length === 1) {
      const run = await execute([...args, ...files], timeout, directory, pair);
      return { status: run.status, streams: [run.stdout] };
    }
    const script = `
      const {spawnSync}=require("node:child_process");
      const [args,files]=JSON.parse(process.argv[1]);
      for(const file of files){
        const run=spawnSync(process.execPath,[...args,file],{encoding:"utf8",maxBuffer:4194304});
        if(run.error)process.exit(125);
        console.log(JSON.stringify(run.stdout));
        if(run.status!==0)process.exitCode=1;
      }`;
    const run = await execute(
      ["-e", script, JSON.stringify([args, files])],
      timeout,
      directory,
      pair,
    );
    const streams = run.stdout
      .trimEnd()
      .split("\n")
      .map((line) => {
        try {
          const stream = JSON.parse(line);
          if (!mysql || typeof stream === "string") return stream;
        } catch (error) {
          if (!mysql) throw error;
        }
        throw new Error("Malformed candidate test stream");
      });
    if (streams.length !== files.length) throw new Error("Incomplete candidate test streams");
    return { status: run.status, streams };
  }
  // Wait for both container removals before either stage can be discarded.
  const runs = await Promise.allSettled([
    candidateRun(paths, verifierTimeouts.candidateTests, stage),
    existing.length
      ? candidateRun(existing, verifierTimeouts.baseCandidateTests, baseStage)
      : undefined,
  ]);
  for (const run of runs) if (run.status === "rejected") throw run.reason;
  const [testRun, parentRun] = runs.map((run) => run.value);
  const candidateTestsPassed = testRun.status === 0;
  if (parentRun?.status) throw new Error("The base candidate test run did not pass");
  const files = existing.map((path, i) => {
    const baseline = passingNames(parentRun.streams[i]);
    if (!baseline.results) throw new Error("The base candidate test run reported no results");
    const edit = policy.runner.candidateTestEdits.find((item) => item.path === path);
    const actual = passingNames(testRun.streams[paths.indexOf(path)]);
    return {
      path,
      removedLines: edit
        ? 0
        : removedLines(
            readFileSync(join(baseStage, path), "utf8"),
            readFileSync(join(stage, path), "utf8"),
          ),
      missingNames: missingNames(baseline.names, actual.names, edit?.names).map(
        redactDatabaseValues,
      ),
    };
  });
  const testPreservation = {
    passed: files.every((file) => !file.removedLines && !file.missingNames.length),
    files,
  };
  // Formatting of the changeable files (runner.formatCheck): the formatter from the pinned image,
  // with the repository's preserved configuration. A non-zero exit is a verdict only when the
  // formatter itself reports unformatted files; anything else is unusable.
  let format;
  if (policy.runner.formatCheck) {
    // Only the root configuration, one thread (the container's process limit), every file named.
    const run = await execute(
      [
        "/deps/node_modules/oxfmt/bin/oxfmt",
        "--check",
        "--threads=1",
        "--disable-nested-config",
        "--config=.oxfmtrc.json",
        ...policy.paths,
      ],
      verifierTimeouts.format,
    );
    // oxfmt reports unformatted files on stdout and parse errors on stderr.
    const lines = `${run.stdout}\n${run.stderr ?? ""}`.split("\n").map((line) => line.trim());
    const named = policy.paths.filter((path) =>
      lines.some(
        (line) => line === path || line.startsWith(`${path} (`) || line.includes(`[${path}:`),
      ),
    );
    const checked = /^Finished in .* on (\d+) files?\b/.exec(
      lines.find((line) => line.startsWith("Finished in ")) ?? "",
    )?.[1];
    if (run.status === 0 && Number(checked) === policy.paths.length)
      format = { passed: true, files: [] };
    else if (
      (run.status === 1 &&
        lines.some((line) => /^Format issues found in above \d+ files/.test(line))) ||
      // A file the formatter cannot parse (exit 2): the candidate's defect, so a verdict.
      (run.status === 2 &&
        lines.includes("Error occurred when checking code style in the above files."))
    )
      format = { passed: false, files: named };
    else throw new Error("The format check reported no result");
  }
  const passed =
    candidateTestsPassed &&
    testPreservation.passed &&
    (regression?.passed ?? true) &&
    (format?.passed ?? true) &&
    acceptanceRun.status === 0 &&
    cases.length === policy.acceptanceCount &&
    protectedAcceptance.every(Boolean);
  const failed = cases.filter((result) => !result.passed);
  const failure = passed
    ? undefined
    : {
        expected: limit(
          `All ${policy.acceptanceCount} protected acceptance cases of ${policy.id} pass and ` +
            `the candidate tests (${policy.runner.candidateTests.join(", ")}) exit 0 and preserve existing lines and passing names except approved edits` +
            (regression ? ` and ${regressionTests.length} protected regression tests pass` : "") +
            (format ? " and the changeable files are formatted." : "."),
        ),
        observed: limit(
          [
            ...files.flatMap((file) => [
              ...(file.removedLines
                ? [`Existing candidate tests: ${file.removedLines} removed line(s) in ${file.path}`]
                : []),
              ...file.missingNames.map(
                (name) => `Existing candidate tests missing or failing: ${name}`,
              ),
            ]),
            `Acceptance: ${cases.length - failed.length}/${policy.acceptanceCount} passed` +
              (cases.length === policy.acceptanceCount ? "" : ` (${cases.length} reported)`),
            ...failed.map(
              ({ name, detail }) => `- ${name}${detail.length ? ": " : ""}${detail.join("; ")}`,
            ),
            `Candidate tests exit ${testRun.status}`,
            ...(regression && !regression.passed
              ? [
                  ...(regression.problem ? [regression.problem] : []),
                  ...(regression.failed.length || !regression.problem
                    ? [
                        `Regression: ${regression.failed.length || "some"} failing tests in ` +
                          `${regressionTests.length} protected regression test files`,
                      ]
                    : []),
                  ...regression.failed.slice(0, 5).map(({ name }) => `- ${name}`),
                ]
              : []),
            ...(format && !format.passed
              ? [
                  `Format: ${format.files.length || "some"} changeable file(s) not formatted`,
                  ...format.files.slice(0, 5).map((path) => `- ${path}`),
                ]
              : []),
          ].join("\n"),
        ),
        reproduce: limit(
          `node scripts/verification/run-node-policy.mjs REPOSITORY ${sha} POLICY_FILE ` +
            `(policy ${policy.id}; acceptance cases are held by the verifier)`,
        ),
      };
  console.log(
    JSON.stringify({
      policy: policy.id,
      ...(mysql && { database: { image: mysql.image } }),
      sha,
      blobs,
      protectedAcceptance,
      acceptanceCases: cases.map(({ name, passed: ok }) => ({ name, passed: ok })),
      candidateTestsPassed,
      testPreservation,
      ...(regression && {
        regressionTestsPassed: regression.passed,
        regressionCases: regression.cases,
        regressionNames: regression.names,
        ...(regression.base && { regressionBase: regression.base }),
        ...(regression.measured && {
          regressionExpectedNames: regression.measured,
          // Reached only when the base run passed completely (else the run is unusable).
          regressionBasePassed: true,
        }),
      }),
      ...(format && { formatPassed: format.passed }),
      ...(failure && { failure }),
    }),
  );
  if (failure) process.exitCode = 1;
} catch (error) {
  console.error(redactDatabaseValues(error.message));
  process.exitCode = 2;
} finally {
  rmSync(stage, { recursive: true, force: true });
  if (baseStage) rmSync(baseStage, { recursive: true, force: true });
}
