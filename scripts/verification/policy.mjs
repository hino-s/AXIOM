import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

// A verification policy is trusted data owned by the verifier, not by the candidate. It fixes
// which repository files a candidate may change, which must stay byte-identical, the size limit,
// and how many protected acceptance cases a passing report must contain.
export const policyIdPattern = /^[a-z0-9][a-z0-9.-]{0,62}-v[0-9]+$/;
const repositoryPath =
  /^(?!-)(?!\.{1,2}(?:\/|$))(?!.*\/\.{1,2}(?:\/|$))(?!.*\/-)[\w.@$-]+(?:\/[\w.@$-]+)*$/;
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
  const { mysql } = runner;
  if (mysql !== undefined) {
    if (
      runner.regressionTests !== undefined ||
      runner.regressionNames !== undefined ||
      runner.formatCheck !== undefined
    )
      fail("runner.mysql cannot be combined with regression tests or formatCheck");
    if (
      !mysql ||
      typeof mysql !== "object" ||
      Array.isArray(mysql) ||
      Object.keys(mysql).some((key) => !["image", "env"].includes(key)) ||
      typeof mysql.image !== "string" ||
      !imagePattern.test(mysql.image)
    )
      fail("runner.mysql requires only a digest-pinned image and env");
    const { env } = mysql;
    const required = ["host", "user", "password", "database"];
    if (
      !env ||
      typeof env !== "object" ||
      Array.isArray(env) ||
      required.some((key) => !Object.hasOwn(env, key)) ||
      Object.keys(env).some((key) => key !== "port" && !required.includes(key))
    )
      fail("runner.mysql.env requires host, user, password, database and optionally port");
    const names = Object.values(env);
    if (
      names.some(
        (name) =>
          typeof name !== "string" ||
          !/^[A-Z][A-Z0-9_]{0,63}$/.test(name) ||
          /^(?:HOME$|PATH$|NO_COLOR$|NODE_|npm_)/.test(name),
      ) ||
      new Set(names).size !== names.length
    )
      fail("runner.mysql.env requires distinct, non-reserved environment variable names");
  }
  const candidateTests = pathList(runner.candidateTests, "runner.candidateTests");
  if (candidateTests.some((path) => !changeable.includes(path) && !preserved.includes(path)))
    fail("runner.candidateTests must name policy files");
  const { candidateTestEdits = [] } = runner;
  const edited = new Set();
  if (!Array.isArray(candidateTestEdits) || candidateTestEdits.length > 200)
    fail("runner.candidateTestEdits");
  for (const edit of candidateTestEdits) {
    if (
      !candidateTests.includes(edit?.path) ||
      edited.has(edit.path) ||
      Object.keys(edit).some((key) => key !== "path" && key !== "names") ||
      (edit.names !== undefined &&
        (!Array.isArray(edit.names) ||
          edit.names.length > 200 ||
          edit.names.some((name) => typeof name !== "string" || !name.length || name.length > 500)))
    )
      fail("runner.candidateTestEdits");
    edited.add(edit.path);
  }
  if (typeof runner.acceptance !== "string" || !/^[\w.-]+\.test\.ts$/.test(runner.acceptance))
    fail("runner.acceptance must be a .test.ts file next to the policy");
  if (!isAbsolute(policyDirectory ?? "")) fail("policy directory must be absolute");
  // Dependencies come from the trusted image, never from the candidate: `links` maps a
  // `node_modules` directory of the staged tree to a directory inside the image. The verifier
  // creates these links itself; they may not name or contain a policy file.
  const links = runner.links ?? {};
  if (typeof links !== "object" || links === null || Array.isArray(links)) fail("runner.links");
  const linkEntries = Object.entries(links);
  if (linkEntries.length > 10) fail("runner.links has too many entries");
  for (const [from, to] of linkEntries) {
    if (!repositoryPath.test(from) || normalize(from) !== from || basename(from) !== "node_modules")
      fail("runner.links keys must be node_modules directories");
    if ([...changeable, ...preserved].some((path) => path === from || path.startsWith(`${from}/`)))
      fail("runner.links may not cover policy files");
    if (
      typeof to !== "string" ||
      !/^\/deps(?:\/[\w.@-]+)*\/node_modules$/.test(to) ||
      normalize(to) !== to
    )
      fail("runner.links targets must be node_modules directories under /deps");
  }
  // Nested link keys would make the verifier create directories through an earlier link.
  if (linkEntries.some(([a]) => linkEntries.some(([b]) => a !== b && b.startsWith(`${a}/`))))
    fail("runner.links keys may not be nested");
  const nodeArgs = runner.nodeArgs ?? [];
  if (
    !Array.isArray(nodeArgs) ||
    nodeArgs.length > 4 ||
    nodeArgs.some((a) => typeof a !== "string" || !/^--conditions=[\w-]+$/.test(a))
  )
    fail("runner.nodeArgs may only set --conditions");
  // Protected regression tests: existing test files of the repository that run against the
  // candidate (for example every test that imports a changeable module). They must be preserved
  // files, so the candidate can neither weaken nor delete them.
  const regressionTests =
    runner.regressionTests === undefined
      ? []
      : pathList(runner.regressionTests, "runner.regressionTests", { allowEmpty: true, max: 500 });
  if (
    regressionTests.some(
      (path) => !preserved.includes(path) || !/\.test\.(?:ts|mjs|js)$/.test(path),
    )
  )
    fail("runner.regressionTests must name preserved test files");
  // The names of the top-level results the regression run must report (a multiset, stored
  // sorted), measured on the unchanged main when the policy is made. Without them a regression
  // run never passes. Names, not only a count: a candidate can end a protected file early
  // (process.exit(0) on import; the file then reports one result named after the file) and pad
  // the count by registering tests itself when imported by another protected file.
  const { regressionNames } = runner;
  if (
    regressionNames !== undefined &&
    (!regressionTests.length ||
      !Array.isArray(regressionNames) ||
      regressionNames.length < 1 ||
      regressionNames.length > 5000 ||
      regressionNames.some(
        (name) =>
          typeof name !== "string" || name.length < 1 || name.length > 1000 || /[\r\n]/.test(name),
      ))
  )
    fail("runner.regressionNames must list the result names of the regression tests");
  // The main commit those names were measured on. A candidate on another base (main moved while
  // the ticket was in flight, e.g. another ticket added tests to a protected file) is compared with
  // the names the verifier measures on that base's own tree instead (run-node-policy.mjs), and the
  // merge gate binds that measurement to the base it merges onto (report-verdict.mjs). Without it
  // the policy's names are compared on every base.
  const { regressionNamesBase } = runner;
  if (
    regressionNamesBase !== undefined &&
    (regressionNames === undefined ||
      typeof regressionNamesBase !== "string" ||
      !/^[0-9a-f]{40}$/.test(regressionNamesBase))
  )
    fail("runner.regressionNamesBase must be the full commit id the regression names come from");
  // Formatting of the changeable files (opt-in). The formatter must read the repository's own
  // configuration, preserved and so unchanged by the candidate, never its defaults.
  const { formatCheck } = runner;
  if (formatCheck !== undefined && typeof formatCheck !== "boolean")
    fail("runner.formatCheck must be a boolean");
  if (formatCheck && !policy.preservedPaths.includes(".oxfmtrc.json"))
    fail("runner.formatCheck needs .oxfmtrc.json among the preserved files");
  // Nor may the candidate own anything that steers the formatter (configuration or ignore rules).
  const steersFormatter = (path) =>
    /^(\.oxfmtrc|oxfmt\.config|\.prettier|\.gitignore$|\.editorconfig$)/.test(basename(path));
  if (formatCheck && changeable.some(steersFormatter))
    fail("runner.formatCheck forbids changeable formatter configuration or ignore files");
  return {
    ...policy,
    runner: {
      kind: runner.kind,
      image: runner.image,
      ...(mysql && { mysql: { image: mysql.image, env: { ...mysql.env } } }),
      candidateTests,
      candidateTestEdits,
      acceptance: join(policyDirectory, runner.acceptance),
      links: Object.fromEntries(linkEntries),
      nodeArgs: [...nodeArgs],
      regressionTests,
      ...(regressionNames !== undefined && { regressionNames: [...regressionNames].sort() }),
      ...(regressionNamesBase !== undefined && { regressionNamesBase }),
      ...(formatCheck && { formatCheck: true }),
    },
  };
}

export function loadPolicy(file) {
  if (typeof file !== "string" || !isAbsolute(file) || !file.endsWith(".json"))
    fail("policy file must be an absolute .json path");
  return parsePolicy(JSON.parse(readFileSync(file, "utf8")), dirname(file));
}
