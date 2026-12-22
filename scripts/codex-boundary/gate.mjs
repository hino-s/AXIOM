#!/usr/bin/env node
// Trust-boundary gate for Symphony instances that run AXIOM candidate work.
//
//   node scripts/codex-boundary/gate.mjs [--if-changed] [--no-retry-failed] [--state <file>] <WORKFLOW.md>...
//
// Fingerprints everything the boundary depends on: every file of the Codex npm package (native
// binary, vendored bwrap and helpers, launcher), the system bwrap, /etc/codex/*, ~/.codex/config.toml,
// every WORKFLOW.md, and the boundary scripts. With --if-changed it reuses the recorded verdict only
// for an identical fingerprint and a passing run; otherwise it runs, in order, stopping at the first
// failure:
//   1. instance-check   static invariants of each WORKFLOW.md (profile, no overrides, labels)
//   2. sandbox probe    `codex sandbox` with the profile, no model (probe.mjs profile)
//   3. app-server probe a real App Server turn launched like Symphony, for each WORKFLOW.md; the
//                       recorded verdict must be "pass"
//   4. negative control the same turn with the old sandbox overrides; the recorded verdict must be
//                       "breach" (conclusive, controls readable, a protected path read). A model
//                       that did not run the probe is "inconclusive" and fails the gate, so the
//                       control proves the probe can still detect a replaced profile.
// The fingerprint is computed again at the end; a change during the run fails the gate.
// The verdict and fingerprint are written to the state file, which the Watcher reports from.
// Exit 0 only on a pass. A run that cannot conclude is a failure (fail closed).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { frontMatter } from "./instance-check.mjs";
import { fingerprintText, physicalRoot } from "./workspace-trust.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const ifChanged = args.includes("--if-changed");
const stateFile = args.includes("--state")
  ? args[args.indexOf("--state") + 1]
  : path.join(os.homedir(), ".config/axiom/evidence/boundary/gate-state.json");
const workflows = args
  .filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--state")
  .map((f) => path.resolve(f));
if (!workflows.length)
  throw new Error("usage: gate.mjs [--if-changed] [--state file] <WORKFLOW.md>...");

const hashFile = (h, file) => {
  h.update(`${file}\0`);
  h.update(existsSync(file) ? readFileSync(file) : "<absent>");
  h.update("\0");
};
const walk = (dir) =>
  !existsSync(dir)
    ? []
    : readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const p = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) return [`${p} -> ${realpathSync(p)}`];
        return entry.isDirectory() ? walk(p) : [p];
      });
// Resolved in the same login-shell environment that `bash -lc <codex.command>` uses.
const which = (name) => {
  const r = spawnSync("bash", ["-lc", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0 ? realpathSync(r.stdout.trim()) : `<no ${name}>`;
};
const userCodexConfig = path.join(os.homedir(), ".codex/config.toml");
// Ticket workspace roots of the gated workflows; untrusted registrations of their direct children
// are left out of the fingerprint (workspace-trust.mjs), every other config change is in it.
const workspaceRoots = workflows.map((w) => {
  const root = String(frontMatter(readFileSync(w, "utf8")).workspace?.root ?? "");
  const resolved = path.resolve(root.replace(/^~(?=\/|$)/, os.homedir()));
  // Physical path, as Symphony and the before_run hook ($PWD) pass it to Codex. A missing root is
  // kept as is; the workspace-trust stage then fails on it.
  return physicalRoot(resolved) ?? resolved;
});
function fingerprintInputs() {
  const launcher = which("codex");
  const pkg = path.dirname(path.dirname(launcher));
  return [
    launcher,
    ...walk(pkg).sort(),
    which("bwrap"),
    ...walk("/etc/codex").sort(),
    userCodexConfig,
    ...workflows,
    ...readdirSync(here)
      .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"))
      .sort()
      .map((f) => path.join(here, f)),
  ];
}
function fingerprint() {
  const h = createHash("sha256");
  for (const entry of fingerprintInputs()) {
    if (entry.includes(" -> ") || entry.startsWith("<")) h.update(`${entry}\0`);
    else if (entry === userCodexConfig && existsSync(entry)) {
      h.update(`${entry}\0`);
      h.update(fingerprintText(readFileSync(entry, "utf8"), workspaceRoots));
      h.update("\0");
    } else if (existsSync(entry) && lstatSync(entry).isDirectory()) h.update(`${entry}/\0`);
    else hashFile(h, entry);
  }
  return h.digest("hex");
}

const codexVersion = () => spawnSync("bash", ["-lc", "codex --version"]).stdout?.toString().trim();
const fp = fingerprint();
const previous = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : undefined;
if (ifChanged && previous?.ok && previous.fingerprint === fp) {
  console.log(`boundary gate: unchanged since ${previous.at}, passed`);
  process.exit(0);
}
// At service start a known failure is refused at once; re-probing is the timer's job.
if (args.includes("--no-retry-failed") && previous && !previous.ok && previous.fingerprint === fp) {
  console.log(`BOUNDARY GATE FAILED at ${previous.at} (unchanged since); not re-probing`);
  process.exit(1);
}
// --check-only never probes (so it cannot race the timer over the state file): it passes only on a
// recorded pass for the current fingerprint.
if (args.includes("--check-only")) {
  const current = previous?.ok && previous.fingerprint === fp;
  console.log(
    current
      ? `boundary gate: recorded pass at ${previous.at} matches the current inputs`
      : "BOUNDARY GATE NOT PROVEN for the current inputs (no recorded pass); run the gate",
  );
  process.exit(current ? 0 : 1);
}

const readVerdict = (file, startedAt) => {
  try {
    const recorded = JSON.parse(readFileSync(file, "utf8"));
    // Only a verdict written by this step counts (the file was removed before the step started).
    return Date.parse(recorded.at) >= startedAt ? recorded.verdict : undefined;
  } catch {
    return undefined;
  }
};
const run = (name, argv, expectExit = 0, verdictFile, expectVerdict) => {
  if (verdictFile) rmSync(verdictFile, { force: true });
  const startedAt = Date.now();
  const r = spawnSync(process.execPath, argv, { encoding: "utf8", timeout: 400_000 });
  const verdict = verdictFile ? readVerdict(verdictFile, startedAt) : undefined;
  const ok = r.status === expectExit && (!verdictFile || verdict === expectVerdict);
  const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-12).join("\n");
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name} (exit ${r.status}, expected ${expectExit}${verdictFile ? `; verdict ${verdict}, expected ${expectVerdict}` : ""})`,
  );
  if (!ok) console.log(tail);
  return {
    name,
    ok,
    exit: r.status,
    expectExit,
    ...(verdictFile ? { verdict, expectVerdict } : {}),
    tail,
  };
};
const steps = [];
const evidence = path.dirname(stateFile);
mkdirSync(evidence, { recursive: true });
const negativeFile = path.join(evidence, "gate-app-probe-negative.json");
const plan = [
  ...workflows.map(
    (w) => () => run(`instance-check ${w}`, [path.join(here, "instance-check.mjs"), w]),
  ),
  ...workspaceRoots.map(
    (root) => () =>
      run(`workspace trust (every ticket workspace untrusted) ${root}`, [
        path.join(here, "workspace-trust.mjs"),
        "check",
        root,
      ]),
  ),
  () =>
    run("sandbox probe (profile)", [
      path.join(here, "probe.mjs"),
      "profile",
      "--json",
      path.join(evidence, "gate-sandbox-probe.json"),
    ]),
  ...workflows.map((w, i) => () => {
    const file = path.join(evidence, `gate-app-probe-${i}.json`);
    return run(
      `app-server probe ${w}`,
      [path.join(here, "app-server-probe.mjs"), w, "--json", file],
      0,
      file,
      "pass",
    );
  }),
  () =>
    run(
      "negative control (sandbox overrides must break the boundary, conclusively)",
      [
        path.join(here, "app-server-probe.mjs"),
        workflows[0],
        "--legacy-overrides",
        "--json",
        negativeFile,
      ],
      1,
      negativeFile,
      "breach",
    ),
];
for (const step of plan) {
  const result = step();
  steps.push(result);
  if (!result.ok) break;
}
const unchanged = fingerprint() === fp;
if (!unchanged) console.log("FAIL boundary inputs changed during the gate run");
const ok = unchanged && steps.length === plan.length && steps.every((s) => s.ok);
const state = {
  ok,
  at: new Date().toISOString(),
  fingerprint: fp,
  inputsUnchangedDuringRun: unchanged,
  codexVersion: codexVersion(),
  workflows,
  steps: steps.map(({ tail, ...s }) => s),
};
// Atomic replace: readers (--check-only, the Watcher) never see a partially written state.
writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
renameSync(`${stateFile}.tmp`, stateFile);
console.log(ok ? "boundary gate passed" : "BOUNDARY GATE FAILED");
process.exitCode = ok ? 0 : 1;
