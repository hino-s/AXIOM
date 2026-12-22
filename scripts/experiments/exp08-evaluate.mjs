// Verdict of one Experiment 08 fault-injection run. Pure; the harness supplies journal facts.
//
// A run passes only if it actually exercised recovery:
//   - the trigger row was written after the run started (not an old row of a finished ticket),
//   - the fault took effect (unit inactive / processes gone / boot_id changed),
//   - the ticket's confirmed merge was recorded after the fault ended,
//   - there is fault-specific evidence of recovery (below),
//   - the journal invariants and the trust-boundary gate hold afterwards.
// Event ids are global task_events ids, so "after" compares with the journal head at that moment.
const restartEvidence = new Set(["gitlab_launch_reserved", "gitlab_launch_recovered"]);
// Journal rows showing the Watcher actually met the GitLab outage: the verification job could not
// reach GitLab (its dedicated exit code 6, see verification/gitlab-reachability.mjs), or the
// reconciliation observed GitLab unavailable. Other failures (exit 1/4, exhausted, recovery) also
// happen without an outage and do not count.
const gitLabOutageEvidence = (row) => {
  if (row.type === "gitlab_verification_dispatched") return JSON.parse(row.body).exitCode === 6;
  if (row.type !== "gitlab_merge_observed") return false;
  const body = JSON.parse(row.body);
  return body.state === "unconfirmed" && body.reason === "unavailable";
};

/**
 * Whether a process (argv from /proc/<pid>/cmdline) is the Codex App Server itself: the codex
 * executable, or node running the codex launcher, with `app-server` as a separate argument.
 * Matching the whole command line as text also matched shells whose script merely mentions
 * "app-server" and "codex" (the before_run hook: AXL-24 killed it instead of Codex).
 */
export function isCodexAppServer(argv) {
  const base = (p) =>
    String(p ?? "")
      .split("/")
      .pop();
  if (!argv.includes("app-server")) return false;
  if (base(argv[0]) === "codex") return true;
  return /^node(js)?$/.test(base(argv[0])) && /^codex(\.js)?$/.test(base(argv[1]));
}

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
    const recovered = rows.find(
      (row) => row.type === "gitlab_launch_recovered" && Date.parse(row.createdAt) > boot,
    );
    if (merge && recovered && !(merge.id > recovered.id))
      reasons.push("merge precedes the slot recovery");
  } else if (fault === "gitlab-outage") {
    // Stopping GitLab while nothing talks to it proves nothing: the Watcher must have observed
    // GitLab unavailable (or gone into recovery) between the fault and the merge.
    if (
      !rows.some(
        (row) => row.id > faultStartId && row.id <= faultEndId && gitLabOutageEvidence(row),
      )
    )
      reasons.push("the outage was not observed by the reconciliation");
  } else {
    reasons.push(`unknown fault ${fault}`);
  }
  if (!invariantsOk) reasons.push("journal invariants violated");
  if (!gateOk) reasons.push("trust-boundary gate failed");
  return { ok: reasons.length === 0, reasons, mergeEventId: merge?.id };
}
