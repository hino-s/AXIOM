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

test("a policy with regression tests requires a report whose regression tests passed", () => {
  const withRegression = policy(["src/y.test.ts"]);
  assert.equal(verdict(report({ regressionTestsPassed: true }), withRegression), "passed");
  assert.equal(
    verdict(report({ regressionTestsPassed: false }), withRegression),
    "behavior-mismatch",
  );
  // A report that does not mention regression (an older verifier) never passes such a policy.
  assert.equal(verdict(report(), withRegression), "behavior-mismatch");
});
