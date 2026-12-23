// Builds a verification policy for a change to AXIOM itself. The trusted side chooses which files
// a ticket may change; this module refuses any choice that would let a candidate change the
// verification mechanism, its own permissions or its dependencies, and preserves every other
// tracked file (the merge gate requires the candidate tree to equal paths + preservedPaths).
//   node scripts/verification/axiom-self-policy.mjs ID TRUSTED_CHECKOUT ACCEPTANCE COUNT IMAGE PATH...
import { execFileSync } from "node:child_process";
import { basename } from "node:path";

import { parsePolicy } from "./policy.mjs";

// Areas a self-improvement ticket may touch at all (prefixes end with "/").
export const changeableAreas = [
  "watcher/src/slack/",
  "watcher/src/integrations/linear/",
  "watcher/src/integrations/slack/",
  "watcher/src/watcher/ops-alert-delivery.ts",
  "watcher/src/watcher/ops-alert-delivery.test.ts",
  "watcher/src/domain/ops-alerts.ts",
  "watcher/src/domain/ops-alerts.test.ts",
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
  // Watcher: merge observation, reconciliation, launch slots, journal, persistence, configuration.
  "watcher/src/watcher/gitlab-heads.ts",
  "watcher/src/watcher/gitlab-linear-mirror.ts",
  "watcher/src/watcher/gitlab-reconciliation.ts",
  "watcher/src/watcher/gitlab-verification-dispatch.ts",
  "watcher/src/watcher/launch-slot.ts",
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

const matches = (path, entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry);

/** Why a path may not be changeable, or undefined when it may. */
export function refusal(path) {
  const name = basename(path);
  if (name === "package.json" || /^tsconfig.*\.json$/.test(name) || name.startsWith(".npmrc"))
    return "dependency or compiler configuration";
  const hit = protectedPaths.find((entry) => matches(path, entry));
  if (hit) return `protected (${hit})`;
  if (!changeableAreas.some((entry) => matches(path, entry))) return "outside the changeable areas";
  return undefined;
}

/** Builds and validates the policy; throws if any requested path is refused or untracked. */
export function buildSelfPolicy({
  id,
  tracked,
  paths,
  acceptance,
  acceptanceCount,
  image,
  candidateTests,
  policyDirectory,
}) {
  const refused = paths.map((path) => [path, refusal(path)]).filter(([, why]) => why);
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
    },
  };
  parsePolicy(policy, policyDirectory);
  return policy;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [id, checkout, acceptance, count, image, ...paths] = process.argv.slice(2);
  const tracked = execFileSync("git", ["-C", checkout, "ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const candidateTests = paths.filter((path) => path.endsWith(".test.ts"));
  const policy = buildSelfPolicy({
    id,
    tracked,
    paths,
    acceptance,
    acceptanceCount: Number(count),
    image,
    candidateTests: candidateTests.length ? candidateTests : paths.slice(0, 1),
    policyDirectory: "/trusted/policies",
  });
  console.log(JSON.stringify(policy, null, 2));
}
