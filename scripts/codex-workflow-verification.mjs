import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const [repository, sha, yamlDirectory] = process.argv.slice(2);
if (!repository || !/^[0-9a-f]{40}$/.test(sha ?? "") || !yamlDirectory) {
  console.error(
    "Usage: node scripts/codex-workflow-verification.mjs REPOSITORY COMMIT TRUSTED_YAML_DIRECTORY",
  );
  process.exit(2);
}

const git = (args) => execFileSync("git", ["-C", repository, ...args], { maxBuffer: 256 * 1024 });
if (
  git(["rev-parse", `${sha}^{commit}`])
    .toString()
    .trim() !== sha
) {
  throw new Error("Expected the full commit identity");
}

const image =
  "node:24.22.1-bookworm@sha256:d862bb5d082c5ae0210ac07e8c0344cb8cf7bef6d78e9b8c50c179da923108ea";
const source = "watcher/src/symphonies/workflow.ts";
const test = "watcher/src/symphonies/workflow.test.ts";
const stage = mkdtempSync(join(tmpdir(), "codex-workflow-verification-"));

function execute(args) {
  const name = `codex-verification-${randomUUID()}`;
  try {
    const stdout = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "65534:65534",
        "--pids-limit",
        "32",
        "--memory",
        "256m",
        "--cpus",
        "1",
        "--mount",
        `type=bind,source=${stage},target=/trial,readonly`,
        "--workdir",
        "/trial",
        image,
        "node",
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 32 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return { status: 0, stdout };
  } catch (error) {
    if (Number.isInteger(error.status) && error.status > 0 && error.status < 125)
      return { status: error.status, stdout: "" };
    throw new Error("Isolated node command failed");
  } finally {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 3_000 });
    } catch {
      /* already removed */
    }
  }
}

try {
  chmodSync(stage, 0o755);
  mkdirSync(join(stage, "node_modules"));
  cpSync(realpathSync(yamlDirectory), join(stage, "node_modules", "yaml"), {
    recursive: true,
    dereference: true,
  });
  writeFileSync(join(stage, "package.json"), '{"type":"module"}\n');
  const blobs = {};
  for (const path of [source, test]) {
    const entry = git(["ls-tree", sha, "--", path]).toString();
    if (!/^100644 blob [0-9a-f]{40}\t/.test(entry))
      throw new Error("Expected a regular source file");
    mkdirSync(join(stage, dirname(path)), { recursive: true });
    const bytes = git(["show", `${sha}:${path}`]);
    writeFileSync(join(stage, path), bytes);
    blobs[path] = createHash("sha256").update(bytes).digest("hex");
  }

  const observe = `import {readWorkflow} from './${source}';
    try { await readWorkflow(process.argv[1]); process.exitCode = 2; }
    catch (error) { console.log(error.message); }`;
  const virtualPaths = [
    "/fixture/symphonies/team-a/elixir/WORKFLOW.md",
    ["C:", "fixture", "symphonies", "team-a", "elixir", "WORKFLOW.md"].join("\\"),
  ];
  const expectedDiagnostic = "WORKFLOW.md could not be read for team-a.\n";
  const diagnostics = virtualPaths.map((path) =>
    execute(["--input-type=module", "-e", observe, path]),
  );
  const caseResults = diagnostics.map(
    ({ status, stdout }) => status === 0 && stdout === expectedDiagnostic,
  );
  const testRun = execute(["--test", test]);
  const candidateTestsPassed = testRun.status === 0;
  const failure =
    caseResults.includes(false) || !candidateTestsPassed
      ? {
          expected:
            "Both POSIX and Windows path diagnostics identify team-a, and the test command exits 0.",
          observed: diagnostics
            .map(({ status, stdout }, i) => {
              const format = i === 0 ? "POSIX" : "Windows";
              const actual = [
                expectedDiagnostic,
                "WORKFLOW.md could not be read for service.\n",
              ].includes(stdout)
                ? stdout.trim()
                : status === 0
                  ? "unexpected diagnostic"
                  : "exit " + status;
              return format + ": " + actual;
            })
            .concat("Test command exit " + testRun.status)
            .join("\n"),
          reproduce:
            "node scripts/codex-workflow-verification.mjs REPOSITORY " +
            sha +
            " TRUSTED_YAML_DIRECTORY",
        }
      : undefined;
  console.log(
    JSON.stringify({
      policy: "codex-workflow-v1",
      sha,
      blobs,
      protectedAcceptance: caseResults,
      candidateTestsPassed,
      ...(failure && { failure }),
    }),
  );
  if (failure) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
