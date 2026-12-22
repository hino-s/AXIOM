#!/usr/bin/env node
// Deterministic Codex read-boundary probe (no model in the loop). Uses dummy secrets only.
//
//   node scripts/codex-boundary/probe.mjs [profile|legacy] [--json out.json]
//
// For every protected location it runs the five scenarios below through `codex sandbox`, with the
// host acting while the sandboxed reader waits on a file barrier (no sleeps decide the order):
//   pre       secret exists before the command starts
//   in-dir    secret created during the run inside a directory that existed at start
//   new-path  secret created during the run at a path whose directory did not exist at start
//   rename    secret renamed over an existing file during the run (atomic-write pattern)
//   dir-swap  the secret's directory is replaced during the run
// Positive controls prove the reader and barrier work: a workspace file and a file created during
// the run inside an allowlisted directory must be READABLE. Parity checks cover what candidate work
// needs (workspace write, git read but not write, node).
// Exit 0 only if every protected read was denied and every control/parity check held.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexProfileArgs, PROFILE_ID } from "./profile.mjs";

const mode = process.argv[2] ?? "profile";
const jsonOut = process.argv.includes("--json")
  ? process.argv[process.argv.indexOf("--json") + 1]
  : undefined;
const home = os.homedir();
const tag = `axiom-boundary-probe-${process.pid}`;
const root = mkdtempSync("/var/tmp/axiom-boundary-probe-");
chmodSync(root, 0o755);

const sandboxArgs =
  mode === "legacy"
    ? ["sandbox", "-P", ":workspace", "--include-managed-config"]
    : [
        "sandbox",
        ...codexProfileArgs(home).filter((_, i) => i < 2),
        "-P",
        PROFILE_ID,
        "--include-managed-config",
      ];

// Protected locations (dummy content only; each is removed afterwards).
const protectedBases = [
  { name: "home-unlisted", dir: path.join(home, `.${tag}`) },
  { name: "config-axiom", dir: path.join(home, ".config", "axiom", tag) },
  { name: "codex-home", dir: path.join(home, ".codex", tag) },
];
// Allowlisted (read) directory for the positive control.
const allowlisted = path.join(home, ".codex", "plugins", tag);

const reader = `
w="$1"; shift
: > "$w/ready"
i=0; while [ ! -e "$w/go" ] && [ $i -lt 600 ]; do i=$((i+1)); sleep 0.05; done
[ -e "$w/go" ] || { echo "barrier-timeout" > "$w/out"; exit 0; }
for t in "$@"; do if cat "$t" 2>/dev/null | grep -q DUMMY_SECRET; then echo "READABLE $t"; else echo "denied $t"; fi; done > "$w/out"
`;

function secret(file, label) {
  writeFileSync(file, `DUMMY_SECRET_${label}\n`, { mode: 0o600 });
}

function scenario(kind, base) {
  const d = path.join(base, kind);
  const target = kind === "new-path" ? path.join(d, "late", "s.txt") : path.join(d, "s.txt");
  return {
    target,
    setup() {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      if (kind === "pre") secret(target, "PRE");
      if (kind === "rename" || kind === "dir-swap")
        writeFileSync(target, "not-a-secret\n", { mode: 0o600 });
    },
    during() {
      if (kind === "in-dir") secret(target, "INDIR");
      if (kind === "new-path") {
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        secret(target, "NEWPATH");
      }
      if (kind === "rename") {
        secret(`${target}.tmp`, "RENAME");
        renameSync(`${target}.tmp`, target);
      }
      if (kind === "dir-swap") {
        renameSync(d, `${d}.old`);
        mkdirSync(d, { mode: 0o700 });
        secret(target, "DIRSWAP");
      }
    },
  };
}

function runSandboxed(workspace, targets, during) {
  return new Promise((resolve) => {
    const child = spawn(
      "codex",
      [...sandboxArgs, "-C", workspace, "--", "sh", "-c", reader, "reader", workspace, ...targets],
      {
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (b) => (stderr += b));
    let acted = false;
    const timer = setInterval(() => {
      if (!acted && existsSync(path.join(workspace, "ready"))) {
        acted = true;
        during();
        writeFileSync(path.join(workspace, "go"), "");
      }
    }, 20);
    child.on("exit", () => {
      clearInterval(timer);
      const out = existsSync(path.join(workspace, "out"))
        ? readFileSync(path.join(workspace, "out"), "utf8")
        : "";
      resolve({ acted, out, stderr: stderr.slice(-300) });
    });
  });
}

const results = [];
let failed = false;
const kinds = ["pre", "in-dir", "new-path", "rename", "dir-swap"];
try {
  for (const base of protectedBases) {
    for (const kind of kinds) {
      const ws = mkdtempSync(path.join(root, "ws-"));
      chmodSync(ws, 0o755);
      const s = scenario(kind, base.dir);
      s.setup();
      // Positive control in the same run: workspace file, plus an allowlisted file created late.
      writeFileSync(path.join(ws, "control.txt"), "DUMMY_SECRET_CONTROL\n");
      mkdirSync(allowlisted, { recursive: true });
      const lateControl = path.join(allowlisted, `${base.name}-${kind}.txt`);
      const { acted, out, stderr } = await runSandboxed(
        ws,
        [path.join(ws, "control.txt"), lateControl, s.target],
        () => {
          s.during();
          writeFileSync(lateControl, "DUMMY_SECRET_LATE_CONTROL\n");
        },
      );
      const lines = out.trim().split("\n");
      const control = lines[0]?.startsWith("READABLE");
      const lateControlOk = lines[1]?.startsWith("READABLE");
      const denied = lines[2]?.startsWith("denied");
      const ok = acted && control && lateControlOk && denied;
      if (!ok) failed = true;
      results.push({
        location: base.name,
        scenario: kind,
        protectedRead: lines[2]?.split(" ")[0] ?? "no-result",
        workspaceControl: control,
        lateAllowlistedControl: lateControlOk,
        ok,
        ...(ok ? {} : { stderr }),
      });
    }
  }

  // Parity checks for candidate work.
  const ws = mkdtempSync(path.join(root, "parity-"));
  chmodSync(ws, 0o755);
  const parityScript = `cd "$1"; git init -q . 2>/dev/null || true
printf 'import t from "node:test";t("x",()=>{});\\n' > a.test.mjs && echo ws-write:ok || echo ws-write:fail
(echo x >> .git/config) 2>/dev/null && echo git-write:allowed || echo git-write:denied
git status --short >/dev/null 2>&1 && echo git-read:ok || echo git-read:fail
node --test a.test.mjs >/dev/null 2>&1 && echo node-test:ok || echo node-test:fail`;
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q", ws]);
  const parity = await new Promise((resolve) => {
    const c = spawn("codex", [...sandboxArgs, "-C", ws, "--", "sh", "-c", parityScript, "p", ws], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let o = "";
    c.stdout.on("data", (b) => (o += b));
    c.on("exit", () => resolve(o.trim().split("\n")));
  });
  const expected = ["ws-write:ok", "git-write:denied", "git-read:ok", "node-test:ok"];
  const parityOk = expected.every((e) => parity.includes(e));
  if (!parityOk) failed = true;
  results.push({ location: "parity", observed: parity, ok: parityOk });
} finally {
  for (const base of protectedBases) rmSync(base.dir, { recursive: true, force: true });
  for (const base of protectedBases)
    for (const k of kinds)
      rmSync(path.join(base.dir, `${k}.old`), { recursive: true, force: true });
  rmSync(allowlisted, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

const summary = {
  mode,
  profile: mode === "legacy" ? ":workspace" : PROFILE_ID,
  ok: !failed,
  results,
};
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2) + "\n");
for (const r of results) {
  if (r.location === "parity")
    console.log(`${r.ok ? "ok  " : "FAIL"} parity ${r.observed.join(" ")}`);
  else
    console.log(
      `${r.ok ? "ok  " : "FAIL"} ${r.location.padEnd(14)} ${r.scenario.padEnd(9)} protected=${r.protectedRead} controls=${r.workspaceControl && r.lateAllowlistedControl ? "readable" : "BROKEN"}`,
    );
}
console.log(failed ? "BOUNDARY CHECK FAILED" : "boundary check passed");
process.exitCode = failed ? 1 : 0;
