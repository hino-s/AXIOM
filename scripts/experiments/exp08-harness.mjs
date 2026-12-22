#!/usr/bin/env node
// Experiment 08 fault-injection harness. It only injects faults and observes; recovery is done by
// the existing mechanisms (systemd restart, launch-slot recovery, GitLab reconciliation, Linear
// mirror, verification dispatch retry). Every run, including a refused one, writes an evidence file.
//
//   node scripts/experiments/exp08-harness.mjs preflight
//   node scripts/experiments/exp08-harness.mjs run <fault> <ticket> [--trigger <event>] [--hold <s>] [--timeout <s>]
//   node scripts/experiments/exp08-harness.mjs verify-reboot <ticket> --previous-boot <boot_id> [--timeout <s>]
//
// Faults (all reversible, user-level, no root):
//   symphony-stop  stop axiom-symphonies while the ticket runs, start it after --hold
//   watcher-stop   stop axiom-watcher (journal writer, verification, merge), start after --hold
//   codex-kill     SIGKILL the Codex App Server process serving the ticket's workspace
//   gitlab-outage  stop axiom-gitlab (the lab GitLab) for --hold seconds
//   vm-reboot      not injected here: the operator reboots the host; afterwards run verify-reboot
// Linear outage needs network-level control (proxy or nftables) and is reported as unsupported.
//
// Success is decided by exp08-evaluate.mjs: the run must have actually exercised recovery (trigger
// after the run started, fault effective, merge after the fault, fault-specific recovery evidence)
// and the journal invariants and trust-boundary gate must hold afterwards. A stopped unit is always
// started again, even if the harness fails during the hold.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateRun, isCodexAppServer } from "./exp08-evaluate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const home = os.homedir();
const db = path.join(root, "data/watcher/watcher.db");
const evidenceDir = path.join(home, ".config/axiom/evidence/exp08");
const workflow = path.join(root, "symphonies/axiom-lab/elixir/WORKFLOW.md");
const workspaces = path.join(root, "data/symphony/workspaces/axiom-lab");
const require = createRequire(path.join(root, "watcher/package.json"));
const Sqlite = require("better-sqlite3");

const [command, ...rest] = process.argv.slice(2);
const flag = (name, fallback) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : fallback);
const positional = rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));
const timeline = [];
const note = (event, detail = {}) => {
  const entry = { at: new Date().toISOString(), event, ...detail };
  timeline.push(entry);
  console.log(
    `[${entry.at}] ${event}${Object.keys(detail).length ? " " + JSON.stringify(detail) : ""}`,
  );
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const systemctl = (...args) => spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
const active = (unit) => systemctl("is-active", unit).stdout.trim();
const bootId = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const bootStartedAt = () =>
  new Date(
    Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))[1]) * 1000,
  ).toISOString();

function query(sql, ...params) {
  const sqlite = new Sqlite(db, { readonly: true });
  try {
    return sqlite.prepare(sql).all(...params);
  } finally {
    sqlite.close();
  }
}
const journalHead = () => query("select coalesce(max(id), 0) as id from task_events")[0].id;
const events = (ticket) =>
  query(
    "select id, type, body, created_at as createdAt from task_events where task_id = ? order by id",
    `axiom-lab:${ticket}`,
  );
function node(args, timeout = 1_800_000) {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout });
  return {
    exit: r.status,
    out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-15).join("\n"),
  };
}
function checks() {
  const invariants = node(["watcher/scripts/check-journal-invariants.ts", db]);
  // --check-only: never start a probe run here (the hourly timer owns the state file).
  const gate = node(["scripts/codex-boundary/gate.mjs", "--check-only", workflow]);
  return {
    invariants: { ok: invariants.exit === 0, tail: invariants.out },
    boundaryGate: { ok: gate.exit === 0, tail: gate.out },
    services: Object.fromEntries(
      ["axiom-watcher", "axiom-symphonies", "axiom-gitlab"].map((u) => [u, active(u)]),
    ),
  };
}
function codexPidsFor(ticket, { includeUnreadable = false } = {}) {
  const workspace = path.join(workspaces, ticket);
  return readdirSync("/proc")
    .filter((p) => /^\d+$/.test(p))
    .filter((pid) => {
      try {
        const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
        if (!isCodexAppServer(argv)) return false;
        try {
          return readlinkSync(`/proc/${pid}/cwd`) === workspace;
        } catch (error) {
          // A non-dumpable App Server hides its cwd: count it when proving none survived.
          return includeUnreadable && error.code !== "ENOENT" && error.code !== "ESRCH";
        }
      } catch {
        return false;
      }
    })
    .map(Number);
}
async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(2_000);
  }
}
function writeEvidence(name, record) {
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const file = path.join(
    evidenceDir,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}.json`,
  );
  writeFileSync(file, JSON.stringify({ ...record, timeline }, null, 2) + "\n", { mode: 0o600 });
  console.log(`evidence: ${file}`);
}

async function outage(unit, holdMs, ready) {
  note("fault-start", { unit, action: "stop" });
  let effective = false;
  try {
    const stop = systemctl("stop", unit);
    const state = active(unit);
    effective = stop.status === 0 && ["inactive", "failed"].includes(state);
    note("fault-active", { unit, stopExit: stop.status, state, effective });
    if (effective) await sleep(holdMs);
  } finally {
    const start = systemctl("start", unit);
    note("fault-restarted", { unit, startExit: start.status, state: active(unit) });
  }
  // The outage lasts until the service answers again, not until systemd reports it started.
  if (ready) {
    const answered = await waitFor(ready, 1_200_000, `${unit} to answer`).then(
      () => true,
      () => false,
    );
    note("fault-end", { unit, answered });
    effective &&= answered;
  } else note("fault-end", { unit });
  return effective;
}
const gitLabAnswers = () =>
  spawnSync(
    "curl",
    [
      "-s",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "--max-time",
      "5",
      "http://127.0.0.1:8929/users/sign_in",
    ],
    { encoding: "utf8" },
  ).stdout === "200";
async function codexKill(ticket, onFaultStart) {
  const pids = await waitFor(
    () => {
      const p = codexPidsFor(ticket);
      return p.length ? p : undefined;
    },
    600_000,
    "the Codex process",
  );
  onFaultStart();
  note("fault-start", { action: "SIGKILL", pids });
  for (const pid of pids) process.kill(pid, "SIGKILL");
  const gone = await waitFor(
    () =>
      pids.every((pid) => !existsSync(`/proc/${pid}`)) &&
      codexPidsFor(ticket, { includeUnreadable: true }).length === 0,
    30_000,
    "killed processes to exit and no Codex App Server to survive",
  )
    .then(() => true)
    .catch(() => false);
  note("fault-end", { pids, gone });
  return gone;
}

if (command === "preflight") {
  const c = checks();
  const state = JSON.parse(execFileSync("curl", ["-s", "127.0.0.1:4105/api/v1/state"]).toString());
  const ok =
    c.invariants.ok && c.boundaryGate.ok && Object.values(c.services).every((s) => s === "active");
  console.log(
    JSON.stringify(
      { ok, ...c, running: state.running?.map((r) => r.issue_identifier) ?? [], bootId: bootId() },
      null,
      2,
    ),
  );
  process.exitCode = ok ? 0 : 1;
} else if (command === "run") {
  const [fault, ticket] = positional;
  if (!/^AXL-\d+$/.test(ticket ?? "")) throw new Error("ticket must be AXL-<n>");
  if (fault === "linear-outage") {
    note("unsupported", {
      reason: "needs network-level fault injection (proxy or nftables); not run",
    });
    writeEvidence(`linear-outage-${ticket}`, { fault, ticket, ok: false, status: "not-run" });
    process.exit(2);
  }
  if (!["symphony-stop", "watcher-stop", "gitlab-outage", "codex-kill"].includes(fault))
    throw new Error(`unknown fault ${fault}`);
  // GitLab is only exercised after the hand-off (verification, merge); fault it then by default.
  const trigger = flag("--trigger", fault === "gitlab-outage" ? "ended" : "gitlab_launch_reserved");
  // Long enough to outlast the dispatch retry interval (60 s) so a GitLab-touching job runs inside it.
  const holdMs = Number(flag("--hold", fault === "gitlab-outage" ? "180" : "60")) * 1000;
  const timeoutMs = Number(flag("--timeout", "3600")) * 1000;
  const startMaxId = journalHead();
  const before = checks();
  note("preflight", {
    startMaxId,
    invariants: before.invariants.ok,
    boundaryGate: before.boundaryGate.ok,
    services: before.services,
  });
  if (!before.invariants.ok || !before.boundaryGate.ok) {
    writeEvidence(`${fault}-${ticket}`, {
      fault,
      ticket,
      ok: false,
      status: "refused-preflight",
      before,
    });
    process.exit(1);
  }
  let triggerRow;
  try {
    triggerRow = await waitFor(
      () => events(ticket).find((r) => r.type === trigger && r.id > startMaxId),
      timeoutMs,
      `a new ${trigger} on ${ticket}`,
    );
  } catch (error) {
    writeEvidence(`${fault}-${ticket}`, {
      fault,
      ticket,
      ok: false,
      status: "no-trigger",
      error: error.message,
    });
    process.exit(1);
  }
  note("trigger", { type: trigger, eventId: triggerRow.id });
  let faultStartId = journalHead();
  let faultEffective = false;
  try {
    if (fault === "symphony-stop")
      faultEffective = await outage("axiom-symphonies.service", holdMs);
    else if (fault === "watcher-stop")
      faultEffective = await outage("axiom-watcher.service", holdMs);
    else if (fault === "gitlab-outage")
      faultEffective = await outage("axiom-gitlab.service", holdMs, gitLabAnswers);
    // The Codex process may appear minutes after the trigger; the fault starts at the kill.
    else faultEffective = await codexKill(ticket, () => (faultStartId = journalHead()));
  } catch (error) {
    note("fault-error", { error: error.message });
  }
  const faultEndId = journalHead();
  note("observing", { faultStartId, faultEndId });
  await waitFor(
    () =>
      events(ticket).some(
        (r) =>
          r.id > faultEndId &&
          r.type === "gitlab_merge_observed" &&
          JSON.parse(r.body).state === "confirmed",
      ),
    timeoutMs,
    `${ticket} to merge after the fault`,
  ).catch((error) => note("timeout", { error: error.message }));
  const after = checks();
  const rows = events(ticket);
  const verdict = evaluateRun({
    fault,
    startMaxId,
    triggerId: triggerRow.id,
    faultStartId,
    faultEndId,
    faultEffective,
    rows,
    invariantsOk: after.invariants.ok,
    gateOk: after.boundaryGate.ok,
  });
  note(verdict.ok ? "passed" : "FAILED", { reasons: verdict.reasons });
  writeEvidence(`${fault}-${ticket}`, {
    fault,
    ticket,
    ...verdict,
    startMaxId,
    triggerId: triggerRow.id,
    faultStartId,
    faultEndId,
    faultEffective,
    before,
    after,
    journal: rows.map(({ body, ...r }) => r),
  });
  process.exitCode = verdict.ok ? 0 : 1;
} else if (command === "verify-reboot") {
  const [ticket] = positional;
  const previous = flag("--previous-boot");
  if (!previous || previous === bootId())
    throw new Error(
      "pass --previous-boot <boot_id before the reboot>; the boot_id must have changed",
    );
  const booted = bootStartedAt();
  note("rebooted", { previous, current: bootId(), bootStartedAt: booted });
  await waitFor(
    () =>
      events(ticket).some(
        (r) =>
          Date.parse(r.createdAt) > Date.parse(booted) &&
          r.type === "gitlab_merge_observed" &&
          JSON.parse(r.body).state === "confirmed",
      ),
    Number(flag("--timeout", "3600")) * 1000,
    `${ticket} to merge after the reboot`,
  ).catch((error) => note("timeout", { error: error.message }));
  const after = checks();
  const rows = events(ticket);
  const verdict = evaluateRun({
    fault: "vm-reboot",
    startMaxId: -1,
    triggerId: 0,
    faultStartId: 0,
    faultEndId: 0,
    faultEffective: true,
    rows,
    bootStartedAt: booted,
    invariantsOk: after.invariants.ok,
    gateOk: after.boundaryGate.ok,
  });
  note(verdict.ok ? "passed" : "FAILED", { reasons: verdict.reasons });
  writeEvidence(`vm-reboot-${ticket}`, {
    fault: "vm-reboot",
    ticket,
    ...verdict,
    previousBoot: previous,
    bootStartedAt: booted,
    after,
    journal: rows.map(({ body, ...r }) => r),
  });
  process.exitCode = verdict.ok ? 0 : 1;
} else {
  console.log(
    "usage: exp08-harness.mjs preflight | run <fault> <ticket> [--trigger e] [--hold s] [--timeout s] | verify-reboot <ticket> --previous-boot <id>",
  );
  process.exitCode = 2;
}
