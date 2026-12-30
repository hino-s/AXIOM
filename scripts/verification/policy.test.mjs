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

test("dependency links point node_modules into the trusted image and cannot cover policy files", () => {
  const withRunner = (runner) => ({ ...valid, runner: { ...valid.runner, ...runner } });
  const ok = parsePolicy(
    withRunner({
      links: {
        node_modules: "/deps/node_modules",
        "watcher/node_modules": "/deps/watcher/node_modules",
      },
      nodeArgs: ["--conditions=test"],
    }),
    "/trusted/policies",
  );
  assert.deepEqual(ok.runner.links["watcher/node_modules"], "/deps/watcher/node_modules");
  assert.deepEqual(ok.runner.nodeArgs, ["--conditions=test"]);
  assert.deepEqual(parsePolicy(valid, "/trusted/policies").runner.links, {});
  const bad = [
    { links: { src: "/deps/node_modules" } },
    { links: { "src/node_modules": "/etc" } },
    { links: { node_modules: "/deps/../etc/node_modules" } },
    { links: { node_modules: "relative/node_modules" } },
    { links: ["node_modules"] },
    {
      links: {
        node_modules: "/deps/node_modules",
        "node_modules/x/node_modules": "/deps/x/node_modules",
      },
    },
    { nodeArgs: ["--require=/tmp/x.js"] },
    { nodeArgs: ["--conditions=test", "--import=evil"] },
  ];
  for (const runner of bad)
    assert.throws(
      () => parsePolicy(withRunner(runner), "/trusted/policies"),
      /Invalid verification policy/,
      JSON.stringify(runner),
    );
  // A link may not shadow a file the policy stages.
  assert.throws(
    () =>
      parsePolicy(
        {
          ...withRunner({ links: { "src/node_modules": "/deps/node_modules" } }),
          preservedPaths: ["src/node_modules/x.js"],
        },
        "/trusted/policies",
      ),
    /cover policy files/,
  );
});

test("regression tests are preserved test files run against the candidate", () => {
  const withRegression = (regressionTests) => ({
    ...valid,
    preservedPaths: [...valid.preservedPaths, "src/other.test.ts", "src/other.ts"],
    runner: { ...valid.runner, regressionTests },
  });
  assert.deepEqual(
    parsePolicy(withRegression(["src/other.test.ts"]), "/p").runner.regressionTests,
    ["src/other.test.ts"],
  );
  assert.deepEqual(parsePolicy(valid, "/p").runner.regressionTests, []);
  for (const regressionTests of [
    ["src/slug.test.ts"], // changeable: the candidate could weaken it
    ["src/missing.test.ts"], // not in the policy
    ["src/other.ts"], // not a test file
    ["src/other.test.ts", "src/other.test.ts"],
    "src/other.test.ts",
  ])
    assert.throws(() => parsePolicy(withRegression(regressionTests), "/p"), /regressionTests/);
});

test("the expected regression names are a non-empty list of test names and need regression tests", () => {
  const base = {
    ...valid,
    preservedPaths: [...valid.preservedPaths, "src/other.test.ts"],
    runner: { ...valid.runner, regressionTests: ["src/other.test.ts"] },
  };
  // Stored sorted, duplicates kept (a multiset: two files may hold tests of the same name).
  assert.deepEqual(
    parsePolicy({ ...base, runner: { ...base.runner, regressionNames: ["b", "a", "b"] } }, "/p")
      .runner.regressionNames,
    ["a", "b", "b"],
  );
  assert.equal(parsePolicy(base, "/p").runner.regressionNames, undefined);
  for (const regressionNames of [[], "a", [1], [""], ["a\nb"], ["x".repeat(1001)]])
    assert.throws(
      () => parsePolicy({ ...base, runner: { ...base.runner, regressionNames } }, "/p"),
      /regressionNames/,
    );
  assert.throws(
    () => parsePolicy({ ...valid, runner: { ...valid.runner, regressionNames: ["a"] } }, "/p"),
    /regressionNames/,
  );
});

test("the commit the regression names were measured on is a full commit id and needs the names", () => {
  const base = {
    ...valid,
    preservedPaths: [...valid.preservedPaths, "src/other.test.ts"],
    runner: { ...valid.runner, regressionTests: ["src/other.test.ts"], regressionNames: ["a"] },
  };
  const commit = "3".repeat(40);
  assert.equal(
    parsePolicy({ ...base, runner: { ...base.runner, regressionNamesBase: commit } }, "/p").runner
      .regressionNamesBase,
    commit,
  );
  assert.equal(parsePolicy(base, "/p").runner.regressionNamesBase, undefined);
  for (const regressionNamesBase of ["3ed3485", "G".repeat(40), "A".repeat(40), 1, null])
    assert.throws(
      () => parsePolicy({ ...base, runner: { ...base.runner, regressionNamesBase } }, "/p"),
      /regressionNamesBase/,
      String(regressionNamesBase),
    );
  const { regressionNames: _, ...withoutNames } = base.runner;
  assert.throws(
    () => parsePolicy({ ...base, runner: { ...withoutNames, regressionNamesBase: commit } }, "/p"),
    /regressionNamesBase/,
  );
});

test("policy paths may not start with a dash (no option injection into git or node)", () => {
  assert.throws(() => parsePolicy({ ...valid, paths: ["-x.ts"] }, "/p"), /paths/);
  assert.throws(
    () => parsePolicy({ ...valid, preservedPaths: ["-r.test.ts"] }, "/p"),
    /preservedPaths/,
  );
  assert.throws(
    () => parsePolicy({ ...valid, paths: ["src/slug.ts", "src/-x.ts"] }, "/p"),
    /paths/,
  );
});

test("policy paths may contain $ (route files such as TanStack's src/routes/$id.tsx)", () => {
  const parsed = parsePolicy(
    {
      ...valid,
      paths: [...valid.paths, "src/routes/$ba.tsx"],
      preservedPaths: [
        ...valid.preservedPaths,
        "src/routes/api.$.ts",
        "src/routes/slides.$slideId.tsx",
      ],
    },
    "/p",
  );
  assert.ok(parsed.paths.includes("src/routes/$ba.tsx"));
  assert.ok(parsed.preservedPaths.includes("src/routes/api.$.ts"));
  // $ adds no other path forms: traversal, absolute paths and leading dashes stay refused.
  for (const path of ["$/../x.ts", "/$x.ts", "-$x.ts", "src/$/../x.ts", "src/$ x.ts"])
    assert.throws(() => parsePolicy({ ...valid, paths: [path] }, "/p"), /paths/, path);
});

test("a format check is opt-in and needs the preserved formatter configuration", () => {
  const withConfig = { ...valid, preservedPaths: [...valid.preservedPaths, ".oxfmtrc.json"] };
  assert.equal(
    parsePolicy({ ...withConfig, runner: { ...valid.runner, formatCheck: true } }, "/p").runner
      .formatCheck,
    true,
  );
  assert.equal(parsePolicy(withConfig, "/p").runner.formatCheck, undefined);
  assert.equal(
    parsePolicy({ ...withConfig, runner: { ...valid.runner, formatCheck: false } }, "/p").runner
      .formatCheck,
    undefined,
  );
  for (const formatCheck of ["yes", 1, null])
    assert.throws(
      () => parsePolicy({ ...withConfig, runner: { ...valid.runner, formatCheck } }, "/p"),
      /formatCheck/,
    );
  // Without the preserved configuration the formatter would silently use its defaults.
  assert.throws(
    () => parsePolicy({ ...valid, runner: { ...valid.runner, formatCheck: true } }, "/p"),
    /formatCheck/,
  );
});

test("with a format check, formatter configuration and ignore files cannot be changeable", () => {
  const withConfig = { ...valid, preservedPaths: [...valid.preservedPaths, ".oxfmtrc.json"] };
  for (const name of [
    "src/.oxfmtrc.json",
    "src/.oxfmtrc.jsonc",
    "src/oxfmt.config.ts",
    "src/.prettierrc",
    "src/.prettierignore",
    "src/.gitignore",
    "src/.editorconfig",
  ])
    assert.throws(
      () =>
        parsePolicy(
          {
            ...withConfig,
            paths: [...valid.paths, name],
            runner: { ...valid.runner, formatCheck: true },
          },
          "/p",
        ),
      /formatCheck/,
      name,
    );
  // Without the check the same paths are a matter for the policy author.
  assert.doesNotThrow(() =>
    parsePolicy({ ...withConfig, paths: [...valid.paths, "src/.editorconfig"] }, "/p"),
  );
});

test("candidate test edits are bounded and scoped to candidate files", () => {
  const parse = (candidateTestEdits) =>
    parsePolicy({ ...valid, runner: { ...valid.runner, candidateTestEdits } }, "/trusted").runner
      .candidateTestEdits;
  const path = valid.runner.candidateTests[0];
  assert.deepEqual(parse(undefined), []);
  assert.deepEqual(parse([{ path }]), [{ path }]);
  for (const bad of [
    null,
    {},
    [null],
    [{ path: "src/slug.ts" }],
    [{ path, typo: [] }],
    [{ path, names: "x" }],
    [{ path, names: [1] }],
    [{ path, names: ["x".repeat(501)] }],
    Array(201).fill({ path }),
  ])
    assert.throws(() => parse(bad), /candidateTestEdits/);
});

test("runner.mysql accepts only pinned isolated database mappings", () => {
  const env = { host: "DB_HOST", user: "DB_USER", password: "DB_PASSWORD", database: "DB_NAME" };
  const mysql = { image, env };
  const parse = (db, options = {}) =>
    parsePolicy({ ...valid, runner: { ...valid.runner, mysql: db, ...options } }, "/trusted")
      .runner;
  assert.deepEqual(parse(mysql).mysql, mysql);
  assert.ok(!Object.hasOwn(parse(undefined), "mysql"));
  for (const bad of [
    null,
    { ...mysql, image: "mysql:8" },
    { ...mysql, extra: true },
    ...[
      { host: "bad" },
      { host: "DB_USER" },
      { port: "A".repeat(65) },
      { other: "OTHER" },
      { password: undefined },
    ].map((changes) => ({ image, env: { ...env, ...changes } })),
  ])
    assert.throws(() => parse(bad), /runner.mysql/);
  for (const options of [
    { regressionTests: [] },
    { regressionNames: ["one"] },
    { formatCheck: true },
  ])
    assert.throws(() => parse(mysql, options), /runner.mysql/);
});

test("mysql rejects reserved environment names", () => {
  for (const host of [
    "HOME",
    "PATH",
    "NO_COLOR",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_EXTRA",
    "npm_config",
  ]) {
    const mysql = {
      image,
      env: { host, user: "DB_USER", password: "DB_PASSWORD", database: "DB_NAME" },
    };
    assert.throws(
      () => parsePolicy({ ...valid, runner: { ...valid.runner, mysql } }, "/trusted"),
      /runner.mysql/,
      host,
    );
  }
});
