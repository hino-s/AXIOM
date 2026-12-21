// Codex project trust for Symphony ticket workspaces.
//
// Codex marks a git checkout it opens as `trusted` in ~/.codex/config.toml, and for trusted (and
// unregistered) projects the unsandboxed App Server loads <workspace>/.codex/config.toml, e.g. MCP
// server commands. Probed 2026-12-21: an `untrusted` entry written before the first session is kept
// by Codex, the project config is then not loaded, and the permission profile still lets the
// candidate write the workspace. So every ticket workspace is registered `untrusted` before Codex
// starts (before_run), and the boundary gate refuses any ticket workspace registered otherwise.
//
//   node workspace-trust.mjs register <workspace>     register (or downgrade to) untrusted
//   node workspace-trust.mjs check <workspace-root>   exit 1 if a workspace under root is not untrusted
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const userConfigPath = () => path.join(os.homedir(), ".codex", "config.toml");
const header = (ws) => `[projects.${JSON.stringify(ws)}]`;

/** Splits TOML text into a preamble and top-level tables ({header, body}), preserving all text. */
function tables(text) {
  const lines = text.split("\n");
  const out = [{ header: undefined, lines: [] }];
  for (const line of lines) {
    if (/^\s*\[[^\]]/.test(line)) out.push({ header: line.trim(), lines: [line] });
    else out.at(-1).lines.push(line);
  }
  return out;
}
const body = (table) =>
  table.lines
    .slice(table.header ? 1 : 0)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

/** Returns the config text with `workspace` registered untrusted (only its own table changes). */
export function withUntrusted(text, workspace) {
  if (!path.isAbsolute(workspace) || workspace.includes('"') || workspace.includes("\n"))
    throw new Error(`unsupported workspace path: ${workspace}`);
  const parts = tables(text);
  const own = parts.filter((t) => t.header === header(workspace));
  if (own.length > 1) throw new Error(`duplicate trust tables for ${workspace}`);
  if (own.length === 1) {
    const b = body(own[0]);
    if (b.length === 1 && /^trust_level\s*=\s*"untrusted"$/.test(b[0])) return text;
    own[0].lines = [header(workspace), 'trust_level = "untrusted"', ""];
    return parts.map((t) => t.lines.join("\n")).join("\n");
  }
  const sep = text.endsWith("\n") || text === "" ? "" : "\n";
  return `${text}${sep}\n${header(workspace)}\ntrust_level = "untrusted"\n`;
}

/** Ticket workspaces (direct children of root) and their trust level ("<other>" for extra keys). */
export function workspaceTrust(text, root) {
  const result = {};
  for (const t of tables(text)) {
    const m = /^\[projects\.("(?:[^"\\]|\\.)*")\]$/.exec(t.header ?? "");
    if (!m) continue;
    const ws = JSON.parse(m[1]);
    if (path.dirname(ws) !== root) continue;
    const b = body(t);
    const level = b.length === 1 ? /^trust_level\s*=\s*"(\w+)"$/.exec(b[0])?.[1] : undefined;
    result[ws] = level ?? "<other>";
  }
  return result;
}

/**
 * The config text as fingerprinted by the boundary gate: tables that only register a direct child
 * of a workspace root as untrusted are dropped (they can only restrict Codex). Everything else,
 * including any trusted ticket workspace, stays in the fingerprint.
 */
export function fingerprintText(text, roots) {
  return tables(text)
    .filter((t) => {
      const m = /^\[projects\.("(?:[^"\\]|\\.)*")\]$/.exec(t.header ?? "");
      if (!m) return true;
      const ws = JSON.parse(m[1]);
      const b = body(t);
      return !(
        roots.includes(path.dirname(ws)) &&
        b.length === 1 &&
        /^trust_level\s*=\s*"untrusted"$/.test(b[0])
      );
    })
    .map((t) => t.lines.join("\n").replace(/\n+$/, ""))
    .join("\n");
}

export function register(workspace, file = userConfigPath()) {
  const text = readFileSync(file, "utf8");
  const next = withUntrusted(text, workspace);
  if (next === text) return false;
  const mode = statSync(file).mode & 0o777;
  writeFileSync(`${file}.axiom-tmp`, next, { mode });
  renameSync(`${file}.axiom-tmp`, file);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const [command, target] = process.argv.slice(2);
  if (command === "register" && target) {
    register(path.resolve(target));
    const level = workspaceTrust(
      readFileSync(userConfigPath(), "utf8"),
      path.dirname(path.resolve(target)),
    )[path.resolve(target)];
    if (level !== "untrusted") {
      console.error(`workspace trust is ${level ?? "missing"} after registration`);
      process.exit(1);
    }
  } else if (command === "check" && target) {
    const bad = Object.entries(
      workspaceTrust(readFileSync(userConfigPath(), "utf8"), path.resolve(target)),
    ).filter(([, l]) => l !== "untrusted");
    for (const [ws, l] of bad) console.log(`NOT UNTRUSTED ${ws} (${l})`);
    process.exit(bad.length ? 1 : 0);
  } else {
    console.error("usage: workspace-trust.mjs register <workspace> | check <workspace-root>");
    process.exit(2);
  }
}
