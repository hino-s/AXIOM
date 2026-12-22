// Static invariants of a Symphony instance that runs AXIOM candidate work.
//
//   node scripts/codex-boundary/instance-check.mjs <WORKFLOW.md>
//
// Fails (exit 1) unless the instance:
//   - runs Codex under the axiom-candidate permissions profile, defined and selected on the codex
//     command exactly as profile.mjs generates it (detects drift of the allowlist), and sends no
//     sandbox override (thread_sandbox / turn_sandbox_policy would silently replace the profile);
//   - dispatches only tickets carrying the explicit execution label and never tickets carrying an
//     incident or observation label.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { codexProfileArgs, PROFILE_ID } from "./profile.mjs";

export const EXECUTION_LABEL = "axiom:run";
export const EXCLUDED_KIND_LABELS = ["kind:incident", "kind:observation"];

const require = createRequire(new URL("../../watcher/package.json", import.meta.url));
const YAML = require("yaml");

export function frontMatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) throw new Error("WORKFLOW.md has no front matter");
  return YAML.parse(match[1]);
}

const norm = (labels) =>
  Array.isArray(labels) ? labels.map((l) => String(l).trim().toLowerCase()) : [];

/** Returns the list of violated invariants (empty when the instance is acceptable). */
export function checkWorkflow(config, home) {
  const problems = [];
  const codex = config?.codex ?? {};
  const tracker = config?.tracker ?? {};
  if (codex.permission_profile !== PROFILE_ID)
    problems.push(`codex.permission_profile must be ${PROFILE_ID}`);
  for (const key of ["thread_sandbox", "turn_sandbox_policy"])
    if (key in codex) problems.push(`codex.${key} must not be set (it replaces the profile)`);
  const command = String(codex.command ?? "");
  const [, definition, , selection] = codexProfileArgs(home);
  if (!command.includes(definition))
    problems.push(
      "codex.command does not define the axiom-candidate profile exactly as profile.mjs",
    );
  if (!command.includes(selection))
    problems.push("codex.command does not select the axiom-candidate profile");
  if (!norm(tracker.required_labels).includes(EXECUTION_LABEL))
    problems.push(`tracker.required_labels must include ${EXECUTION_LABEL}`);
  for (const label of EXCLUDED_KIND_LABELS)
    if (!norm(tracker.excluded_labels).includes(label))
      problems.push(`tracker.excluded_labels must include ${label}`);
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  const problems = checkWorkflow(frontMatter(readFileSync(file, "utf8")), process.env.HOME);
  for (const p of problems) console.log(`FAIL ${p}`);
  console.log(problems.length ? "instance check failed" : "instance check passed");
  process.exitCode = problems.length ? 1 : 0;
}
