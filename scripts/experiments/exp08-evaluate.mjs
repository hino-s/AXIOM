// Verdict of one Experiment 08 fault-injection run. Pure; the harness supplies journal facts.
//
// A run passes only if it actually exercised recovery:
//   - the trigger row was written after the run started (not an old row of a finished ticket),
//   - the fault took effect (unit inactive / processes gone / boot_id changed),
//   - the ticket's confirmed merge was recorded after the fault ended,
//   - there is fault-specific evidence of recovery (below),
//   - the journal invariants and the trust-boundary gate hold afterwards.
// Event ids are global task_events ids, so "after" compares with the journal head at that moment.
const restartEvidence = new Set(["gitlab_launch_reserved", "gitlab_launch_recovered", "started"]);

export function evaluateRun({
  fault,
  startMaxId,
  triggerId,
  faultStartId,
  faultEndId,
  faultEffective,
  rows,
  bootStartedAt,
  invariantsOk,
  gateOk,
}) {
  const reasons = [];
  if (!(triggerId > startMaxId)) reasons.push("trigger row predates the run");
  if (!faultEffective) reasons.push("fault did not take effect");
  const merges = rows.filter(
    (row) => row.type === "gitlab_merge_observed" && JSON.parse(row.body).state === "confirmed",
  );
  const merge = merges.find((row) => row.id > faultEndId);
  if (merges.some((row) => row.id <= faultEndId)) reasons.push("merged before the fault ended");
  if (!merge) reasons.push("no confirmed merge after the fault");
  if (fault === "symphony-stop" || fault === "codex-kill") {
    if (!rows.some((row) => row.id > faultStartId && restartEvidence.has(row.type)))
      reasons.push("no relaunch or slot recovery after the fault");
  } else if (fault === "watcher-stop") {
    if (!rows.some((row) => row.id > faultEndId && row.type === "gitlab_merge_intent"))
      reasons.push("no merge intent recorded by the restarted Watcher");
  } else if (fault === "vm-reboot") {
    const boot = Date.parse(bootStartedAt ?? "");
    if (
      !rows.some((row) => row.type === "gitlab_launch_reserved" && Date.parse(row.createdAt) < boot)
    )
      reasons.push("no launch reserved before the reboot");
    if (
      !rows.some(
        (row) => row.type === "gitlab_launch_recovered" && Date.parse(row.createdAt) > boot,
      )
    )
      reasons.push("no launch slot recovered after the reboot");
    if (!merge || !(Date.parse(merge.createdAt) > boot)) reasons.push("no merge after the reboot");
  } else if (fault !== "gitlab-outage") {
    reasons.push(`unknown fault ${fault}`);
  }
  if (!invariantsOk) reasons.push("journal invariants violated");
  if (!gateOk) reasons.push("trust-boundary gate failed");
  return { ok: reasons.length === 0, reasons, mergeEventId: merge?.id };
}
