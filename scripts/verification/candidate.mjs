// Classifies a merge request head before verification. Pure; the job supplies GitLab facts.
//
//   none   no candidate to verify (exit 3): the MR is not open, its head already has a verdict, or
//          its head is already part of the target history (the branch was cut from an older
//          target and nothing was submitted yet; it only looks "behind")
//   stale  a submitted candidate whose parent is not the current target head (exit 4, re-base)
//   ready  a single commit on the current target head: verify it
export function classifyCandidate({
  mrState,
  head,
  target,
  verifiedHeads,
  headParents,
  mergeBase,
}) {
  if (mrState !== "opened" || head === target || verifiedHeads.includes(head)) return "none";
  // merge-base(head, target) === head means head is an ancestor of the target.
  if (mergeBase === head) return "none";
  if (headParents.length !== 1 || headParents[0] !== target) return "stale";
  return "ready";
}
