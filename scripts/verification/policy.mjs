import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";

// A verification policy is trusted data owned by the verifier, not by the candidate. It fixes
// which repository files a candidate may change, which must stay byte-identical, the size limit,
// and how many protected acceptance cases a passing report must contain.
export const policyIdPattern = /^[a-z0-9][a-z0-9.-]{0,62}-v[0-9]+$/;
const repositoryPath = /^(?!\.{1,2}(?:\/|$))(?!.*\/\.{1,2}(?:\/|$))[\w.@-]+(?:\/[\w.@-]+)*$/;
const imagePattern = /^[\w.:/-]+@sha256:[0-9a-f]{64}$/;

function fail(message) {
  throw new Error(`Invalid verification policy: ${message}`);
}

// `paths` (what a candidate may change) stays small; `preservedPaths` only add constraints and may
// list a whole repository (the merge gate reads at most 5000 tree entries).
function pathList(value, name, { allowEmpty = false, max = 50 } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > max)
    fail(`${name} must be a list of repository paths`);
  for (const path of value)
    if (typeof path !== "string" || !repositoryPath.test(path) || normalize(path) !== path)
      fail(`${name} contains an invalid path`);
  if (new Set(value).size !== value.length) fail(`${name} contains duplicates`);
  return [...value];
}

export function parsePolicy(value, policyDirectory) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("not an object");
  const { id, target = "main", paths, preservedPaths, maxBytes, acceptanceCount, runner } = value;
  if (typeof id !== "string" || !policyIdPattern.test(id)) fail("id");
  if (target !== "main") fail("target must be main");
  const changeable = pathList(paths, "paths");
  const preserved = pathList(preservedPaths, "preservedPaths", { allowEmpty: true, max: 5000 });
  if (changeable.some((path) => preserved.includes(path))) fail("paths overlap preservedPaths");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 262144) fail("maxBytes");
  if (!Number.isSafeInteger(acceptanceCount) || acceptanceCount < 1 || acceptanceCount > 200)
    fail("acceptanceCount");
  const policy = {
    id,
    target,
    paths: changeable,
    preservedPaths: preserved,
    maxBytes,
    acceptanceCount,
  };
  if (runner === undefined) return policy;
  if (typeof runner !== "object" || runner === null || runner.kind !== "node-test")
    fail("runner.kind must be node-test");
  if (typeof runner.image !== "string" || !imagePattern.test(runner.image))
    fail("runner.image must be pinned by digest");
  const candidateTests = pathList(runner.candidateTests, "runner.candidateTests");
  if (candidateTests.some((path) => !changeable.includes(path) && !preserved.includes(path)))
    fail("runner.candidateTests must name policy files");
  if (typeof runner.acceptance !== "string" || !/^[\w.-]+\.test\.ts$/.test(runner.acceptance))
    fail("runner.acceptance must be a .test.ts file next to the policy");
  if (!isAbsolute(policyDirectory ?? "")) fail("policy directory must be absolute");
  return {
    ...policy,
    runner: {
      kind: runner.kind,
      image: runner.image,
      candidateTests,
      acceptance: join(policyDirectory, runner.acceptance),
    },
  };
}

export function loadPolicy(file) {
  if (typeof file !== "string" || !isAbsolute(file) || !file.endsWith(".json"))
    fail("policy file must be an absolute .json path");
  return parsePolicy(JSON.parse(readFileSync(file, "utf8")), dirname(file));
}
