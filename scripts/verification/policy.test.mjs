import assert from "node:assert/strict";
import { test } from "node:test";

import { parsePolicy } from "./policy.mjs";

const image =
  "docker.io/library/node:24.22.1-bookworm@sha256:d862bb5d082c5ae0210ac07e8c0344cb8cf7bef6d78e9b8c50c179da923108ea";
const valid = {
  id: "axl-07b-slug-v1",
  paths: ["src/slug.ts", "src/slug.test.ts"],
  preservedPaths: [".gitignore", "package.json"],
  maxBytes: 16384,
  acceptanceCount: 9,
  runner: {
    kind: "node-test",
    image,
    candidateTests: ["src/slug.test.ts"],
    acceptance: "AXL-1.acceptance.test.ts",
  },
};

test("a policy fixes the changeable files, preserved files and acceptance size", () => {
  const policy = parsePolicy(valid, "/trusted/policies");
  assert.deepEqual(policy.paths, valid.paths);
  assert.equal(policy.target, "main");
  assert.equal(policy.runner.acceptance, "/trusted/policies/AXL-1.acceptance.test.ts");
  assert.deepEqual(parsePolicy({ ...valid, runner: undefined }, undefined).acceptanceCount, 9);
});

test("policies reject escapes, overlaps, unpinned images and empty acceptance", () => {
  const invalid = [
    { ...valid, id: "Slug" },
    { ...valid, paths: ["../outside.ts"] },
    { ...valid, paths: ["src/../slug.ts"] },
    { ...valid, paths: ["/etc/passwd"] },
    { ...valid, preservedPaths: ["src/slug.ts"] },
    { ...valid, acceptanceCount: 0 },
    { ...valid, target: "develop" },
    { ...valid, runner: { ...valid.runner, image: "node:24" } },
    { ...valid, runner: { ...valid.runner, acceptance: "../x.test.ts" } },
    { ...valid, runner: { ...valid.runner, candidateTests: ["src/other.test.ts"] } },
  ];
  for (const policy of invalid)
    assert.throws(() => parsePolicy(policy, "/trusted/policies"), /Invalid verification policy/);
  assert.throws(() => parsePolicy(valid, "relative"), /Invalid verification policy/);
});

test("a large repository can be fully preserved, while the changeable set stays small", () => {
  const files = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}/f${i}.ts`);
  // AXIOM itself has ~465 files: every file outside `paths` must be listed as preserved.
  const large = parsePolicy({ ...valid, preservedPaths: files(460, "keep") }, "/trusted/policies");
  assert.equal(large.preservedPaths.length, 460);
  assert.throws(
    () => parsePolicy({ ...valid, preservedPaths: files(5001, "keep") }, "/trusted/policies"),
    /preservedPaths/,
  );
  assert.throws(
    () => parsePolicy({ ...valid, paths: files(51, "src") }, "/trusted/policies"),
    /paths must be a list/,
  );
});
