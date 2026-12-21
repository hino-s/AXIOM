#!/usr/bin/env node
// Experiment 08 fault-injection harness. It only injects faults and observes; recovery is done by
// the existing mechanisms (systemd restart, launch-slot recovery, GitLab reconciliation, Linear
// mirror, verification dispatch retry). Every run writes an evidence file.
//
//   node scripts/experiments/exp08-harness.mjs preflight
//   node scripts/experiments/exp08-harness.mjs run <fault> <ticket> [--trigger <event>] [--hold <s>] [--timeout <s>]
//   node scripts/experiments/exp08-harness.mjs verify-reboot <ticket> [--timeout <s>]
//
// Faults (all reversible, user-level, no root):
//   symphony-stop  stop axiom-symphonies while the ticket runs, start it after --hold
//   watcher-stop   stop axiom-watcher (journal writer, verification, merge), start after --hold
//   codex-kill     SIGKILL the Codex App Server process serving the ticket's workspace
//   gitlab-outage  stop axiom-gitlab (the lab GitLab) for --hold seconds
//   vm-reboot      not injected here: needs a host reboot by the operator; afterwards run
//                  verify-reboot, which requires a new boot_id and then waits like `run`
// Linear outage needs network-level control (proxy or nftables) and is reported as unsupported.
//
// Success of a run = the ticket reaches a terminal journal state (confirmed merge or exhausted
// retry budget) within --timeout, the journal invariants hold for every bound task, and the
// trust-boundary gate still passes.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

function events(ticket) {
  const sqlite = new Sqlite(db, { readonly: true });
  try {
    return sqlite
      .prepare(
        "select id, type, body, created_at as createdAt from task_events where task_id = ? order by id",
      )
      .all(`axiom-lab:${ticket}`);
  } finally {
    sqlite.close();
  }
}
function terminal(rows) {
  for (const row of rows) {
    if (row.type === "gitlab_merge_observed" && JSON.parse(row.body).state === "confirmed")
      return { state: "merged", mergedHead: JSON.parse(row.body).mergedHead, eventId: row.id };
  }
  const verdicts = rows
    .filter((r) => r.type === "gitlab_verification")
    .map((r) => JSON.parse(r.body));
  const last = verdicts.at(-1);
  if (last?.verification === "failed" && last.attempt >= 2)
    return { state: "retry-budget-exhausted" };
  return undefined;
}
function node(args, timeout = 1_800_000) {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout });
  return {
    exit: r.status,
    out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-15).join("\n"),
  };
}
function checks() {
  const invariants = node(["watcher/scripts/check-journal-invariants.ts", db]);
  const gate = node(["scripts/codex-boundary/gate.mjs", "--if-changed", workflow]);
  return {
    invariants: { ok: invariants.exit === 0, tail: invariants.out },
    boundaryGate: { ok: gate.exit === 0, tail: gate.out },
    services: Object.fromEntries(
      ["axiom-watcher", "axiom-symphonies", "axiom-gitlab"].map((u) => [u, active(u)]),
    ),
  };
}
function codexPidsFor(ticket) {
  const workspace = path.join(workspaces, ticket);
  return readdirSync("/proc")
    .filter((p) => /^\d+$/.test(p))
    .filter((pid) => {
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        return (
          cmd.includes("app-server") &&
          /codex/.test(cmd) &&
          readlinkSync(`/proc/${pid}/cwd`) === workspace
        );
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
async function outage(unit, holdMs) {
  note("fault-start", { unit, action: "stop" });
  systemctl("stop", unit);
  note("fault-active", { unit, state: active(unit) });
  await sleep(holdMs);
  systemctl("start", unit);
  note("fault-end", { unit, action: "start", state: active(unit) });
}
function writeEvidence(name, record) {
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const file = path.join(
    evidenceDir,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}.json`,
  );
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  console.log(`evidence: ${file}`);
}
async function observe(ticket, timeoutMs) {
  const outcome = await waitFor(
    () => terminal(events(ticket)),
    timeoutMs,
    `${ticket} to reach a terminal state`,
  ).catch((error) => ({ state: "timeout", error: error.message }));
  note("outcome", outcome);
  return outcome;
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
  const trigger = flag("--trigger", "gitlab_launch_reserved");
  const holdMs = Number(flag("--hold", "60")) * 1000;
  const timeoutMs = Number(flag("--timeout", "3600")) * 1000;
  const before = checks();
  note("preflight", {
    invariants: before.invariants.ok,
    boundaryGate: before.boundaryGate.ok,
    services: before.services,
  });
  if (!before.invariants.ok || !before.boundaryGate.ok)
    throw new Error("preflight failed; not injecting");
  const triggerRow = await waitFor(
    () => events(ticket).find((r) => r.type === trigger),
    timeoutMs,
    `${trigger} on ${ticket}`,
  );
  note("trigger", { type: trigger, eventId: triggerRow.id });
  if (fault === "symphony-stop") await outage("axiom-symphonies.service", holdMs);
  else if (fault === "watcher-stop") await outage("axiom-watcher.service", holdMs);
  else if (fault === "gitlab-outage") await outage("axiom-gitlab.service", holdMs);
  else if (fault === "codex-kill") {
    const pids = await waitFor(
      () => {
        const p = codexPidsFor(ticket);
        return p.length ? p : undefined;
      },
      600_000,
      "the Codex process",
    );
    for (const pid of pids) process.kill(pid, "SIGKILL");
    note("fault-start", { action: "SIGKILL", pids });
  } else if (fault === "linear-outage") {
    note("unsupported", {
      reason: "needs network-level fault injection (proxy or nftables); not run",
    });
    writeEvidence(`linear-outage-${ticket}`, { fault, ticket, status: "not-run", timeline });
    process.exit(2);
  } else throw new Error(`unknown fault ${fault}`);
  const outcome = await observe(ticket, timeoutMs);
  const after = checks();
  const ok = outcome.state === "merged" && after.invariants.ok && after.boundaryGate.ok;
  note(ok ? "passed" : "FAILED");
  writeEvidence(`${fault}-${ticket}`, {
    fault,
    ticket,
    ok,
    outcome,
    before,
    after,
    timeline,
    journal: events(ticket).map(({ body, ...r }) => r),
  });
  process.exitCode = ok ? 0 : 1;
} else if (command === "verify-reboot") {
  const [ticket] = positional;
  const previous = flag("--previous-boot");
  if (!previous || previous === bootId())
    throw new Error(
      "pass --previous-boot <boot_id before the reboot>; the boot_id must have changed",
    );
  note("rebooted", { previous, current: bootId() });
  const outcome = await observe(ticket, Number(flag("--timeout", "3600")) * 1000);
  const after = checks();
  const recovered = events(ticket)
    .filter((r) => r.type === "gitlab_launch_recovered")
    .map((r) => r.id);
  const ok = outcome.state === "merged" && after.invariants.ok && after.boundaryGate.ok;
  writeEvidence(`vm-reboot-${ticket}`, {
    fault: "vm-reboot",
    ticket,
    ok,
    outcome,
    recoveredSlotEvents: recovered,
    after,
    timeline,
  });
  process.exitCode = ok ? 0 : 1;
} else {
  console.log(
    "usage: exp08-harness.mjs preflight | run <fault> <ticket> [--trigger e] [--hold s] [--timeout s] | verify-reboot <ticket> --previous-boot <id>",
  );
  process.exitCode = 2;
}
