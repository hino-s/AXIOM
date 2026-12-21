// Codex permissions profile for AXIOM candidate work (implementation turns run by Symphony).
//
// Allowlist, not denylist: a sandboxed command sees only the paths below. Anything else under
// $HOME (tokens, journals, policies, snapshots) stays invisible whether it existed before the
// command started or appeared while it ran (created, renamed over, or its directory replaced).
// The managed /etc/codex/requirements.toml deny_read list still applies on top of this.
//
// Codex lets an explicit `sandbox` / `sandboxPolicy` silently replace the selected profile, so
// Symphony must run with `codex.permission_profile` set (it then sends neither).
import os from "node:os";

export const PROFILE_ID = "axiom-candidate";

export function candidateProfile(home = os.homedir()) {
  return {
    description: "AXIOM candidate work: allowlisted reads, workspace writes",
    filesystem: {
      ":minimal": "read",
      ":slash_tmp": "write",
      ":tmpdir": "write",
      [`${home}/.local/share/mise`]: "read",
      [`${home}/.local/share/corepack-bin`]: "read",
      [`${home}/.cache/node/corepack`]: "read",
      [`${home}/.npm-global/lib/node_modules/@openai/codex`]: "read",
      [`${home}/.codex/tmp`]: "read",
      [`${home}/.codex/plugins`]: "read",
      ":workspace_roots": { ".": "write", ".git": "read", ".codex": "read", ".agents": "read" },
    },
  };
}

const quote = (s) => JSON.stringify(s);
function inline(value) {
  if (typeof value === "string") return quote(value);
  return `{${Object.entries(value)
    .map(([k, v]) => `${quote(k)}=${inline(v)}`)
    .join(",")}}`;
}

/** `permissions={...}` value for `codex --config`, defining only this profile. */
export function permissionsConfigValue(home = os.homedir()) {
  return `{${quote(PROFILE_ID)}=${inline(candidateProfile(home))}}`;
}

/** Arguments that define and select the profile on a `codex` command line. */
export function codexProfileArgs(home = os.homedir()) {
  return [
    "--config",
    `permissions=${permissionsConfigValue(home)}`,
    "--config",
    `default_permissions="${PROFILE_ID}"`,
  ];
}

/** Paths that must never be readable from candidate work, used by the static guard test. */
export function forbiddenRoots(home = os.homedir()) {
  return [
    home,
    `${home}/.codex`,
    `${home}/.config`,
    `${home}/.config/axiom`,
    `${home}/.hermes`,
    `${home}/.ssh`,
    `${home}/.claude`,
    `${home}/.local/share/containers`,
    `${home}/axiom`,
    `${home}/axiom/data`,
    "/run/user",
    "/var/lib/axiom-verifier",
  ];
}
