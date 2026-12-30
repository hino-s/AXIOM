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
  // passes such a policy; the names are checked again here behind the verifier). Main's names are
  // the policy's when the candidate's base is the commit they were measured on (or the policy does
  // not say which commit that was); on any other base they are the names the verifier measured on
  // the base tree, and only if the report says it measured exactly the base this gate merges onto.
  // In that measured case the names are checked here only against the verifier's own report
  // (regressionExpectedNames, measured on the base tree), not against data the gate holds itself:
  // the gate's second check then adds no defence in depth beyond binding the measurement to this
  // base and to a base run that passed completely (regressionBasePassed; a failing base run would
  // let an early exit match a crashing file's file-level name). A wrong measurement by the
  // verifier is not caught here.
  const regressionRequired = (policy.runner?.regressionTests?.length ?? 0) > 0;
  const policyNames = Array.isArray(policy.runner?.regressionNames)
    ? policy.runner.regressionNames
    : undefined;
  const namesBase = policy.runner?.regressionNamesBase;
  const measuredHere =
    policyNames !== undefined && namesBase !== undefined && namesBase !== expectedBase;
  const expectedNames = measuredHere
    ? report.regressionBase === expectedBase &&
      report.regressionBasePassed === true &&
      Array.isArray(report.regressionExpectedNames) &&
      report.regressionExpectedNames.length > 0
      ? [...report.regressionExpectedNames].sort()
      : undefined
    : policyNames && [...policyNames].sort();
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
    (!policy.runner?.candidateTests?.length || report.testPreservation?.passed === true) &&
    regressionOk &&
    formatOk &&
    Array.isArray(report.protectedAcceptance) &&
    report.protectedAcceptance.length === policy.acceptanceCount &&
    report.protectedAcceptance.every((pass) => pass === true)
    ? "passed"
    : "behavior-mismatch";
}
