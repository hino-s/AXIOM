import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { reportVerdict } from "./report-verdict.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const head = "a".repeat(40);
const base = "b".repeat(40);
const files = { "src/x.ts": "export const x = 1;\n" };
const policy = (regressionTests = []) => ({
  id: "p-v1",
  paths: ["src/x.ts"],
  acceptanceCount: 2,
  runner: { regressionTests },
});
const report = (extra = {}) => ({
  policy: "p-v1",
  sha: head,
  blobs: { "src/x.ts": sha(files["src/x.ts"]) },
  protectedAcceptance: [true, true],
  candidateTestsPassed: true,
  ...extra,
});
const verdict = (r, p = policy()) =>
  reportVerdict({ report: r, policy: p, files, head, expectedBase: base, observedBase: base });

test("a report for this head, policy and content with every check passing is passed", () => {
  assert.equal(verdict(report()), "passed");
});

test("a report about another head, base, policy or content is a mismatch", () => {
  assert.equal(verdict(report({ sha: "c".repeat(40) })), "report-mismatch");
  assert.equal(verdict(report({ policy: "q-v1" })), "report-mismatch");
  assert.equal(verdict(report({ blobs: { "src/x.ts": sha("other") } })), "report-mismatch");
  assert.equal(
    reportVerdict({
      report: report(),
      policy: policy(),
      files,
      head,
      expectedBase: base,
      observedBase: "d".repeat(40),
    }),
    "report-mismatch",
  );
});

test("failing acceptance, a wrong acceptance count or failing candidate tests are behaviour mismatches", () => {
  assert.equal(verdict(report({ protectedAcceptance: [true, false] })), "behavior-mismatch");
  assert.equal(verdict(report({ protectedAcceptance: [true] })), "behavior-mismatch");
  assert.equal(verdict(report({ candidateTestsPassed: false })), "behavior-mismatch");
});

test("a policy with regression tests requires a report whose regression tests passed with main's names", () => {
  const withRegression = {
    ...policy(["src/y.test.ts"]),
    runner: { regressionTests: ["src/y.test.ts"], regressionNames: ["a", "b"] },
  };
  const ok = { regressionTestsPassed: true, regressionNames: ["a", "b"] };
  assert.equal(verdict(report(ok), withRegression), "passed");
  assert.equal(
    verdict(report({ ...ok, regressionTestsPassed: false }), withRegression),
    "behavior-mismatch",
  );
  // Names other than main's, or none, never pass (defence in depth behind the verifier).
  for (const regressionNames of [["a"], ["a", "c"], ["a", "b", "b"], undefined, "a,b"])
    assert.equal(
      verdict(report({ ...ok, regressionNames }), withRegression),
      "behavior-mismatch",
      String(regressionNames),
    );
  // A policy with regression tests but no expected names never passes.
  assert.equal(verdict(report(ok), policy(["src/y.test.ts"])), "behavior-mismatch");
  // A report that does not mention regression (an older verifier) never passes such a policy.
  assert.equal(verdict(report(), withRegression), "behavior-mismatch");
});

// AXL-51: main moved after the policy's names were measured on it (policy base P); the verifier
// then measures the names on the candidate's base and reports them with that base.
test("on a base other than the policy's, the report's names must equal those measured on this base", () => {
  const policyBase = "e".repeat(40);
  const moved = {
    ...policy(["src/y.test.ts"]),
    runner: {
      regressionTests: ["src/y.test.ts"],
      regressionNames: ["a", "b"],
      regressionNamesBase: policyBase,
    },
  };
  const ok = {
    regressionTestsPassed: true,
    regressionNames: ["a", "b", "c"],
    regressionBase: base,
    regressionExpectedNames: ["c", "b", "a"],
    regressionBasePassed: true,
  };
  assert.equal(verdict(report(ok), moved), "passed");
  for (const [why, extra] of [
    ["failed", { regressionTestsPassed: false }],
    // Names of a base run that failed (security review of 875af3b) or of an older verifier.
    ["base run not reported as passed", { regressionBasePassed: undefined }],
    ["base run failed", { regressionBasePassed: false }],
    ["base run passed as a string", { regressionBasePassed: "true" }],
    ["measured on another base", { regressionBase: "d".repeat(40) }],
    ["measured on the policy's base", { regressionBase: policyBase }],
    ["no base", { regressionBase: undefined }],
    ["nothing measured", { regressionExpectedNames: undefined }],
    ["empty measurement", { regressionExpectedNames: [], regressionNames: [] }],
    ["missing name", { regressionNames: ["a", "b"] }],
    ["unexpected name", { regressionNames: ["a", "b", "c", "d"] }],
    ["duplicate name", { regressionNames: ["a", "b", "c", "c"] }],
    ["not a list", { regressionExpectedNames: "a,b,c" }],
  ])
    assert.equal(verdict(report({ ...ok, ...extra }), moved), "behavior-mismatch", why);

  // On the policy's own base the policy's names decide; measured names in the report are ignored.
  const same = { ...moved, runner: { ...moved.runner, regressionNamesBase: base } };
  assert.equal(verdict(report(ok), same), "behavior-mismatch");
  assert.equal(
    verdict(report({ ...ok, regressionNames: ["a", "b"], regressionExpectedNames: ["x"] }), same),
    "passed",
  );
  // A policy that does not record its base keeps comparing with its own names.
  const legacy = { ...moved, runner: { ...moved.runner, regressionNamesBase: undefined } };
  assert.equal(verdict(report(ok), legacy), "behavior-mismatch");
});

test("a policy with a format check requires a report whose format check passed", () => {
  const formatted = { ...policy(), runner: { regressionTests: [], formatCheck: true } };
  assert.equal(verdict(report({ formatPassed: true }), formatted), "passed");
  for (const formatPassed of [false, undefined, "true"])
    assert.equal(
      verdict(report({ formatPassed }), formatted),
      "behavior-mismatch",
      String(formatPassed),
    );
  // Policies without the check are unaffected.
  assert.equal(verdict(report()), "passed");
});

test("candidate test policies require passing preservation evidence", () => {
  const p = policy();
  p.runner.candidateTests = ["src/x.ts"];
  for (const passed of [undefined, false, true])
    assert.equal(
      verdict(report({ testPreservation: passed === undefined ? undefined : { passed } }), p),
      passed ? "passed" : "behavior-mismatch",
    );
});
