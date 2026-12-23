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
  // A policy with protected regression tests passes only on a report that ran them, passed, and
  // reported exactly main's result names (a report from a verifier that does not know them never
  // passes such a policy; the names are checked again here behind the verifier).
  const regressionRequired = (policy.runner?.regressionTests?.length ?? 0) > 0;
  const expectedNames = Array.isArray(policy.runner?.regressionNames)
    ? [...policy.runner.regressionNames].sort()
    : undefined;
  const regressionOk =
    !regressionRequired ||
    (report.regressionTestsPassed === true &&
      expectedNames !== undefined &&
      Array.isArray(report.regressionNames) &&
      report.regressionNames.length === expectedNames.length &&
      [...report.regressionNames].sort().every((name, i) => name === expectedNames[i]));
  // A policy with a format check passes only on a report whose format check passed.
  const formatOk = policy.runner?.formatCheck !== true || report.formatPassed === true;
  return report.candidateTestsPassed === true &&
    regressionOk &&
    formatOk &&
    Array.isArray(report.protectedAcceptance) &&
    report.protectedAcceptance.length === policy.acceptanceCount &&
    report.protectedAcceptance.every((pass) => pass === true)
    ? "passed"
    : "behavior-mismatch";
}
