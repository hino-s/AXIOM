import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { loadPolicy } from "./policy.mjs";

// Independent verification for `node-test` policies. The candidate's files are read from Git
// objects, staged with the verifier's protected acceptance test, and executed in a container
// without network, capabilities, or writable root. Prints one JSON report.
// Exit 0: passed. Exit 1: behavior or candidate test failure (report printed). Exit 2: unusable.
const [repository, sha, policyFile] = process.argv.slice(2);
if (!repository || !/^[0-9a-f]{40}$/.test(sha ?? "") || !policyFile) {
  console.error("Usage: node scripts/verification/run-node-policy.mjs REPOSITORY COMMIT POLICY");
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

function execute(args, timeout = 120_000) {
  const name = `axiom-verification-${randomUUID()}`;
  const mount =
    cli === "podman"
      ? ["--volume", `${stage}:/trial:ro,Z`]
      : ["--mount", `type=bind,source=${stage},target=/trial,readonly`];
  try {
    const stdout = execFileSync(
      cli,
      [
        "run",
        "--rm",
        "--name",
        name,
        "--network",
        "none",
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
    if (Number.isInteger(error.status) && error.status > 0 && error.status < 125)
      return {
        status: error.status,
        stdout: String(error.stdout ?? ""),
        stderr: String(error.stderr ?? ""),
      };
    throw new Error("Isolated node command failed");
  } finally {
    try {
      execFileSync(cli, ["rm", "-f", name], { stdio: "ignore", timeout: 10_000 });
    } catch {
      /* already removed */
    }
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

try {
  // The container runs as UID 65534, so staged files must be world-readable whatever the
  // caller's umask is (the Watcher unit runs with UMask=0077); set modes explicitly.
  chmodSync(stage, 0o755);
  const stagedDirectory = (path) => {
    mkdirSync(path, { recursive: true });
    for (let directory = path; directory.startsWith(stage); directory = dirname(directory)) {
      chmodSync(directory, 0o755);
      if (directory === stage) break;
    }
  };
  const blobs = {};
  for (const path of [...policy.paths, ...policy.preservedPaths]) {
    const entry = git(["ls-tree", sha, "--", path]).toString();
    // Changeable files must be plain files; preserved files may also be executable (the merge
    // gate checks their mode and content are unchanged).
    const mode = policy.paths.includes(path)
      ? /^(100644) blob [0-9a-f]{40}\t/
      : /^(100644|100755) blob [0-9a-f]{40}\t/;
    const match = mode.exec(entry);
    if (!match) throw new Error("Expected a regular file");
    stagedDirectory(join(stage, dirname(path)));
    const bytes = git(["show", `${sha}:${path}`]);
    if (policy.paths.includes(path) && bytes.length > policy.maxBytes)
      throw new Error("A changeable file exceeds the policy size limit");
    writeFileSync(join(stage, path), bytes);
    chmodSync(join(stage, path), match[1] === "100755" ? 0o755 : 0o644);
    if (policy.paths.includes(path)) blobs[path] = createHash("sha256").update(bytes).digest("hex");
  }
  const acceptanceName = ".acceptance/" + basename(policy.runner.acceptance);
  stagedDirectory(join(stage, ".acceptance"));
  copyFileSync(policy.runner.acceptance, join(stage, acceptanceName));
  chmodSync(join(stage, acceptanceName), 0o644);
  // Trusted dependency links into the pinned image (dangling on the host). Created by the verifier
  // after staging; the policy guarantees they cover no staged file, and the stage is mounted
  // read-only, so candidate code cannot redirect them.
  for (const [from, to] of Object.entries(policy.runner.links)) {
    stagedDirectory(join(stage, dirname(from)));
    symlinkSync(to, join(stage, from));
  }
  const nodeArgs = policy.runner.nodeArgs;

  const acceptanceRun = execute([...nodeArgs, "--test", "--test-reporter=tap", acceptanceName]);
  const cases = topLevelResults(acceptanceRun.stdout);
  // The acceptance file always holds at least one case, and even a candidate that fails to load
  // is reported as a failing file. No TAP result at all means the runner itself did not work;
  // that must never become a verdict about the candidate.
  if (cases.length === 0) throw new Error("The acceptance run reported no results");
  const protectedAcceptance = cases.map(({ passed }) => passed);
  const testRun = execute([...nodeArgs, "--test", ...policy.runner.candidateTests]);
  const candidateTestsPassed = testRun.status === 0;
  // Protected regression tests (preserved files, so unchanged by the candidate), one file at a
  // time to stay within the container's process limit. Like the acceptance run, a run without
  // any result is unusable, never a verdict.
  const regressionTests = policy.runner.regressionTests;
  let regression;
  if (regressionTests.length) {
    const run = execute(
      [...nodeArgs, "--test", "--test-reporter=tap", "--test-concurrency=1", ...regressionTests],
      240_000,
    );
    const results = topLevelResults(run.stdout);
    if (results.length === 0) throw new Error("The regression run reported no results");
    const expected = policy.runner.regressionNames;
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
      problem:
        expected === undefined
          ? "no expected regression test names in the policy"
          : sameNames
            ? undefined
            : [
                `Regression: results differ from main (${results.length} results, expected ${expected.length})`,
                ...missing.slice(0, 3).map((name) => `- missing: ${name}`),
                ...unexpected.slice(0, 3).map((name) => `- unexpected: ${name}`),
              ].join("\n"),
    };
  }
  // Formatting of the changeable files (runner.formatCheck): the formatter from the pinned image,
  // with the repository's preserved configuration. A non-zero exit is a verdict only when the
  // formatter itself reports unformatted files; anything else is unusable.
  let format;
  if (policy.runner.formatCheck) {
    // Only the root configuration, one thread (the container's process limit), every file named.
    const run = execute([
      "/deps/node_modules/oxfmt/bin/oxfmt",
      "--check",
      "--threads=1",
      "--disable-nested-config",
      "--config=.oxfmtrc.json",
      ...policy.paths,
    ]);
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
            `the candidate tests (${policy.runner.candidateTests.join(", ")}) exit 0` +
            (regression ? ` and ${regressionTests.length} protected regression tests pass` : "") +
            (format ? " and the changeable files are formatted." : "."),
        ),
        observed: limit(
          [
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
      sha,
      blobs,
      protectedAcceptance,
      acceptanceCases: cases.map(({ name, passed: ok }) => ({ name, passed: ok })),
      candidateTestsPassed,
      ...(regression && {
        regressionTestsPassed: regression.passed,
        regressionCases: regression.cases,
        regressionNames: regression.names,
      }),
      ...(format && { formatPassed: format.passed }),
      ...(failure && { failure }),
    }),
  );
  if (failure) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
