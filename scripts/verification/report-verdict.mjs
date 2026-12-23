import { createHash } from "node:crypto";

// The merge gate's decision about a verifier report: does it describe exactly this head, base,
// policy and candidate content, and did every check the policy requires pass?
// Returns "passed", "report-mismatch" or "behavior-mismatch".
// `head` and `observedBase` are what the gate sees on GitLab now; `expectedBase` is the main commit
// the verification job started from.
export function reportVerdict({ report, policy, files, head, expectedBase, observedBase }) {
  if (head !== report.sha || observedBase !== expectedBase || report.policy !== policy.id)
    return "report-mismatch";
  const matched = policy.paths.every(
    (path) => createHash("sha256").update(files[path]).digest("hex") === report.blobs?.[path],
  );
  if (!matched) return "report-mismatch";
  // A policy with protected regression tests passes only on a report that ran them and passed
  // (a report from a verifier that does not know them never passes such a policy).
  const regressionRequired = (policy.runner?.regressionTests?.length ?? 0) > 0;
  return report.candidateTestsPassed === true &&
    (!regressionRequired || report.regressionTestsPassed === true) &&
    Array.isArray(report.protectedAcceptance) &&
    report.protectedAcceptance.length === policy.acceptanceCount &&
    report.protectedAcceptance.every((pass) => pass === true)
    ? "passed"
    : "behavior-mismatch";
}
