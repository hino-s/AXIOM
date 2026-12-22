import assert from "node:assert/strict";
import test from "node:test";
import { classifyCandidate } from "./candidate.mjs";

const [seed, old, main, cand, other] = ["a", "b", "c", "d", "e"].map((c) => c.repeat(40));
const facts = (overrides) => ({
  mrState: "opened",
  head: cand,
  target: main,
  verifiedHeads: [],
  headParents: [main],
  mergeBase: main,
  ...overrides,
});

test("a single commit on the current target is ready", () => {
  assert.equal(classifyCandidate(facts()), "ready");
});

test("a branch cut from an older target with nothing submitted is not a candidate", () => {
  // Experiment 07B AXL-5: verification started between the Linear hand-off and the after_run
  // push, saw the bind-time branch head (old main) and treated it as a stale candidate.
  assert.equal(
    classifyCandidate(facts({ head: old, headParents: [seed], mergeBase: old })),
    "none",
  );
});

test("a submitted candidate on an older target is stale", () => {
  assert.equal(classifyCandidate(facts({ headParents: [old], mergeBase: old })), "stale");
});

test("a head with more than one parent is stale, never ready", () => {
  assert.equal(classifyCandidate(facts({ headParents: [main, other] })), "stale");
});

test("closed requests, the target itself and already verified heads are not candidates", () => {
  assert.equal(classifyCandidate(facts({ mrState: "merged" })), "none");
  assert.equal(classifyCandidate(facts({ head: main, mergeBase: main })), "none");
  assert.equal(classifyCandidate(facts({ verifiedHeads: [cand] })), "none");
});
