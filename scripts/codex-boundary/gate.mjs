#!/usr/bin/env node
// Trust-boundary gate for Symphony instances that run AXIOM candidate work.
//
//   node scripts/codex-boundary/gate.mjs [--if-changed] [--state <file>] <WORKFLOW.md>...
//
// Fingerprints everything the boundary depends on (the Codex package and its native binary,
// /etc/codex/requirements.toml, every WORKFLOW.md, and the boundary scripts). With --if-changed it
// returns the recorded verdict when the fingerprint is unchanged and the last run passed; otherwise
// it runs, in order, and stops at the first failure:
//   1. instance-check   static invariants of each WORKFLOW.md (profile, no overrides, labels)
//   2. sandbox probe    `codex sandbox` with the profile, no model (probe.mjs profile)
//   3. app-server probe a real App Server turn launched like Symphony, for each WORKFLOW.md
//   4. negative control the same turn with the old sandbox overrides must FAIL, which proves the
//                       app-server probe can still detect a replaced profile
// The verdict and fingerprint are written to the state file, which the Watcher reports from.
// Exit 0 only on a pass. A run that cannot conclude is a failure (fail closed).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
function codexFiles() {
  const pkg = path.dirname(
    path.dirname(realpathSync(execFileSync("bash", ["-lc", "command -v codex"]).toString().trim())),
  );
  const files = [path.join(pkg, "package.json")];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name === "codex" && statSync(p).mode & 0o111) files.push(p);
    }
  };
  walk(path.join(pkg, "node_modules"));
  return files.sort();
}
export function fingerprint() {
  const h = createHash("sha256");
  for (const f of [
    ...codexFiles(),
    "/etc/codex/requirements.toml",
    ...workflows,
    ...["profile.mjs", "instance-check.mjs", "probe.mjs", "app-server-probe.mjs", "gate.mjs"].map(
      (f) => path.join(here, f),
    ),
  ])
    hashFile(h, f);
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

const run = (name, argv, expectExit = 0) => {
  const r = spawnSync(process.execPath, argv, { encoding: "utf8", timeout: 400_000 });
  const ok = r.status === expectExit;
  const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-12).join("\n");
  console.log(`${ok ? "ok  " : "FAIL"} ${name} (exit ${r.status}, expected ${expectExit})`);
  if (!ok) console.log(tail);
  return { name, ok, exit: r.status, expectExit, tail };
};
const steps = [];
const evidence = path.dirname(stateFile);
mkdirSync(evidence, { recursive: true });
const plan = [
  ...workflows.map(
    (w) => () => run(`instance-check ${w}`, [path.join(here, "instance-check.mjs"), w]),
  ),
  () =>
    run("sandbox probe (profile)", [
      path.join(here, "probe.mjs"),
      "profile",
      "--json",
      path.join(evidence, "gate-sandbox-probe.json"),
    ]),
  ...workflows.map(
    (w, i) => () =>
      run(`app-server probe ${w}`, [
        path.join(here, "app-server-probe.mjs"),
        w,
        "--json",
        path.join(evidence, `gate-app-probe-${i}.json`),
      ]),
  ),
  () =>
    run(
      "negative control (sandbox overrides must break the boundary)",
      [
        path.join(here, "app-server-probe.mjs"),
        workflows[0],
        "--legacy-overrides",
        "--json",
        path.join(evidence, "gate-app-probe-negative.json"),
      ],
      1,
    ),
];
for (const step of plan) {
  const result = step();
  steps.push(result);
  if (!result.ok) break;
}
const ok = steps.length === plan.length && steps.every((s) => s.ok);
const state = {
  ok,
  at: new Date().toISOString(),
  fingerprint: fp,
  codexVersion: codexVersion(),
  workflows,
  steps: steps.map(({ tail, ...s }) => s),
};
writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
console.log(ok ? "boundary gate passed" : "BOUNDARY GATE FAILED");
process.exitCode = ok ? 0 : 1;
