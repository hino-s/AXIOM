// Builds a verification policy for a change to AXIOM itself. The trusted side chooses which files
// a ticket may change; this module refuses any choice that would let a candidate change the
// mechanism that judges it (verifier, merge gate, verification dispatch, policies, safety alerts,
// journal, launch slots, evaluation) or its dependencies, including any module that such code
// imports, and preserves every other tracked file (the merge gate requires the candidate tree to
// equal paths + preservedPaths).
//
// Limit (see docs/experiment-10-self-improvement.md): changeable modules still run inside the
// Watcher process once integrated, with its credentials and journal access. The gate cannot
// constrain that; the independent review before integration into the runtime checkout is the
// control for it.
//   node scripts/verification/axiom-self-policy.mjs ID TRUSTED_CHECKOUT ACCEPTANCE COUNT IMAGE PATH...
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";

import { parsePolicy } from "./policy.mjs";

// Areas a self-improvement ticket may touch at all (prefixes end with "/").
export const changeableAreas = [
  "watcher/src/slack/",
  "watcher/src/integrations/linear/",
  "watcher/src/integrations/slack/",
];

// Never changeable, even inside a changeable area. Prefixes end with "/"; other entries are exact.
export const protectedPaths = [
  // Verification, merge gate, boundary probes, verification dispatch and policies.
  "scripts/verification/",
  "scripts/gitlab-trust-boundary/",
  "scripts/codex-boundary/",
  "scripts/policies/",
  "scripts/dashboard/",
  "scripts/codex-workflow-gate.mjs",
  "scripts/codex-workflow-verification.mjs",
  "scripts/gitlab-verification-job.mjs",
  "scripts/gitlab-bind-task.mjs",
  "scripts/gitlab-rebase-candidate.mjs",
  "scripts/gitlab-workspace-hook.mjs",
  // Watcher: merge observation, reconciliation, launch slots, journal, persistence, configuration,
  // and the operational safety alerts (boundary gate failure, verification not concluding).
  "watcher/src/watcher/gitlab-heads.ts",
  "watcher/src/watcher/gitlab-linear-mirror.ts",
  "watcher/src/watcher/gitlab-reconciliation.ts",
  "watcher/src/watcher/gitlab-verification-dispatch.ts",
  "watcher/src/watcher/launch-slot.ts",
  "watcher/src/watcher/ops-alert-delivery.ts",
  "watcher/src/watcher/ops-alert-delivery.test.ts",
  "watcher/src/domain/ops-alerts.ts",
  "watcher/src/domain/ops-alerts.test.ts",
  "watcher/src/domain/gitlab-launch-holder.ts",
  "watcher/src/domain/gitlab-reconciliation.ts",
  "watcher/src/domain/gitlab-task-state.ts",
  "watcher/src/domain/journal-invariants.ts",
  "watcher/src/integrations/gitlab/",
  "watcher/src/persistence/",
  "watcher/src/config/",
  "watcher/src/entrypoints/",
  "watcher/src/symphonies/",
  "watcher/drizzle/",
  // Orchestration, workflows, CI, repository and dependency configuration.
  "symphonies/",
  "symphony_template/",
  "config/",
  ".github/",
  "run.sh",
  "AGENTS.md",
  ".gitignore",
  ".node-version",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "renovate.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  // Evaluation (metrics, intervention log), evidence and handoff state are not candidate output;
  // the mission, trust model and recorded decisions define what verification means.
  "scripts/metrics/",
  "docs/",
];

// Composition roots wire every Watcher module together; they are protected files, but their
// imports are not followed (that would make all Watcher code protected). Runtime privileges of
// integrated code are the integration review's concern (see the header).
export const compositionRoots = ["watcher/src/entrypoints/"];

const matches = (path, entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry);
const isProtected = (path) => protectedPaths.some((entry) => matches(path, entry));

const relativeImport = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;

/** Tracked modules reachable through relative imports from protected (non-root) modules. */
export function protectedImportClosure(tracked, read) {
  const modules = new Set(tracked.filter((p) => /\.(?:m?[jt]s)$/.test(p)));
  const queue = [...modules].filter(
    (p) => isProtected(p) && !compositionRoots.some((r) => matches(p, r)),
  );
  const reached = new Set();
  while (queue.length) {
    const file = queue.pop();
    for (const [, spec] of read(file).matchAll(relativeImport)) {
      const target = normalize(join(dirname(file), spec));
      if (modules.has(target) && !reached.has(target)) {
        reached.add(target);
        queue.push(target);
      }
    }
  }
  return reached;
}

/** Why a path may not be changeable, or undefined when it may. */
export function refusal(path, importedByProtected = new Set()) {
  const name = basename(path);
  if (name === "package.json" || /^tsconfig.*\.json$/.test(name) || name.startsWith(".npmrc"))
    return "dependency or compiler configuration";
  const hit = protectedPaths.find((entry) => matches(path, entry));
  if (hit) return `protected (${hit})`;
  if (importedByProtected.has(path)) return "imported by protected code";
  if (!changeableAreas.some((entry) => matches(path, entry))) return "outside the changeable areas";
  return undefined;
}

/** Builds and validates the policy; throws if any requested path is refused or untracked. */
export function buildSelfPolicy({
  id,
  tracked,
  read,
  paths,
  acceptance,
  acceptanceCount,
  image,
  candidateTests,
  policyDirectory,
  regressionNames,
  regressionNamesBase,
}) {
  const closure = protectedImportClosure(tracked, read);
  const refused = paths.map((path) => [path, refusal(path, closure)]).filter(([, why]) => why);
  if (refused.length)
    throw new Error(`refused: ${refused.map(([p, why]) => `${p}: ${why}`).join("; ")}`);
  const missing = paths.filter((path) => !tracked.includes(path));
  if (missing.length) throw new Error(`not tracked: ${missing.join(", ")}`);
  const policy = {
    id,
    paths,
    preservedPaths: tracked.filter((path) => !paths.includes(path)),
    maxBytes: 65536,
    acceptanceCount,
    runner: {
      kind: "node-test",
      image,
      candidateTests,
      acceptance,
      links: {
        node_modules: "/deps/node_modules",
        "watcher/node_modules": "/deps/watcher/node_modules",
        "config/node_modules": "/deps/config/node_modules",
      },
      nodeArgs: ["--conditions=test"],
      // Every preserved Watcher test runs against the candidate: changeable modules are imported
      // by protected Watcher code, whose tests must keep passing.
      regressionTests: tracked
        .filter((path) => path.startsWith("watcher/") && path.endsWith(".test.ts"))
        .filter((path) => !paths.includes(path))
        .sort(),
      // Result names measured on the unchanged main (the verifier reports them); without them no
      // candidate passes.
      ...(regressionNames !== undefined && { regressionNames: [...regressionNames].sort() }),
      // The lab main commit those names were measured on: a candidate rebuilt on a later main is
      // compared with the names measured on its own base (policy.mjs).
      ...(regressionNamesBase !== undefined && { regressionNamesBase }),
      // The changeable files must be formatted as the repository requires (its CI checks this;
      // the verifier did not, so an unformatted candidate merged on lab).
      formatCheck: true,
    },
  };
  parsePolicy(policy, policyDirectory);
  return policy;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  // --regression-names=FILE: a JSON list of result names (the verifier's regressionNames for the
  // unchanged main). --regression-names-base=SHA: the main commit they were measured on.
  const flag = args.find((arg) => arg.startsWith("--regression-names="));
  const baseFlag = args.find((arg) => arg.startsWith("--regression-names-base="));
  const [id, checkout, acceptance, count, image, ...paths] = args.filter(
    (arg) => arg !== flag && arg !== baseFlag,
  );
  const tracked = execFileSync("git", ["-C", checkout, "ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const candidateTests = paths.filter((path) => path.endsWith(".test.ts"));
  if (!candidateTests.length) throw new Error("name at least one changeable .test.ts file");
  const policy = buildSelfPolicy({
    id,
    tracked,
    read: (file) => readFileSync(join(checkout, file), "utf8"),
    paths,
    acceptance,
    acceptanceCount: Number(count),
    image,
    candidateTests,
    policyDirectory: "/trusted/policies",
    ...(flag && {
      regressionNames: JSON.parse(readFileSync(flag.slice("--regression-names=".length), "utf8")),
    }),
    ...(baseFlag && { regressionNamesBase: baseFlag.slice("--regression-names-base=".length) }),
  });
  console.log(JSON.stringify(policy, null, 2));
}
