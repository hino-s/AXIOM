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
import { randomBytes } from "node:crypto";
import {
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
  return trustAudit(text, root).workspaces;
}

const canonicalHeader = /^\[projects\.("(?:[^"\\]|\\.)*")\]$/;
/**
 * Fail-closed audit of the trust registrations for ticket workspaces under `root`. Only the
 * canonical form written by Codex and by register() is understood:
 *     [projects."<absolute path>"]
 *     trust_level = "<level>"
 * Any other way the config could mention `projects` or the root (dotted keys, a [projects] table,
 * inline tables, literal-quoted or commented or spaced headers, escaped key names, duplicates, the
 * root path anywhere else) is reported as unparsed, so `check` fails instead of guessing.
 */
export function trustAudit(text, root) {
  const workspaces = {};
  const unparsed = [];
  const seen = new Set();
  const lines = text.split("\n");
  let inCanonical = false;
  lines.forEach((raw, index) => {
    const line = raw.replace(/\r$/, "");
    const trimmed = line.trim();
    // Multi-line strings are the only TOML syntax that carries arbitrary lines; a line-based reader
    // could take their contents for tables, so any of them makes the audit fail.
    if (line.includes('"""') || line.includes("'''")) {
      unparsed.push({ line: index + 1, text: `multi-line string: ${trimmed}` });
      inCanonical = false;
      return;
    }
    if (!trimmed || trimmed.startsWith("#")) return;
    if (trimmed.startsWith("[")) {
      const m = canonicalHeader.exec(trimmed);
      inCanonical = Boolean(m);
      if (m) {
        let ws;
        try {
          ws = JSON.parse(m[1]);
        } catch {
          unparsed.push({ line: index + 1, text: trimmed });
          inCanonical = false;
          return;
        }
        if (seen.has(ws)) unparsed.push({ line: index + 1, text: `duplicate ${trimmed}` });
        // A non-normalised spelling of a path under the root (//, /./, trailing slash, ..).
        if (ws.includes(root) && (ws !== path.normalize(ws) || (ws.length > 1 && ws.endsWith("/"))))
          unparsed.push({ line: index + 1, text: `non-normalised path ${trimmed}` });
        seen.add(ws);
        return;
      }
      if (/projects/.test(trimmed) || trimmed.includes("\\") || trimmed.includes(root))
        unparsed.push({ line: index + 1, text: trimmed });
      return;
    }
    if (inCanonical) return; // canonical table bodies are judged below
    const key = trimmed.split("=")[0];
    if (/projects/.test(key) || key.includes("\\") || trimmed.includes(root))
      unparsed.push({ line: index + 1, text: trimmed });
  });
  for (const t of tables(text)) {
    const m = canonicalHeader.exec((t.header ?? "").replace(/\r$/, ""));
    if (!m) continue;
    let ws;
    try {
      ws = JSON.parse(m[1]);
    } catch {
      continue;
    }
    if (path.dirname(ws) !== root) continue;
    const b = body(t);
    const level = b.length === 1 ? /^trust_level\s*=\s*"(\w+)"$/.exec(b[0])?.[1] : undefined;
    workspaces[ws] = level ?? "<other>";
  }
  return { workspaces, unparsed };
}

/** Problems that make `check` fail: unparsed mentions, non-untrusted or unregistered workspaces. */
export function trustProblems(text, root, existingWorkspaces = []) {
  const { workspaces, unparsed } = trustAudit(text, root);
  return [
    ...unparsed.map((u) => `UNPARSED line ${u.line}: ${u.text}`),
    ...Object.entries(workspaces)
      .filter(([, level]) => level !== "untrusted")
      .map(([ws, level]) => `NOT UNTRUSTED ${ws} (${level})`),
    ...existingWorkspaces
      .filter((ws) => workspaces[ws] === undefined)
      .map((ws) => `UNREGISTERED ${ws}`),
  ];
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
      let ws;
      try {
        ws = JSON.parse(m[1]);
      } catch {
        return true; // kept in the fingerprint; the trust audit reports it
      }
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
  // A unique, exclusively created temporary file: no stale tmp can supply its mode or content.
  const tmp = `${file}.axiom-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, next, { mode, flag: "wx" });
  try {
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return true;
}

/** The physical workspace root, or undefined when it does not exist. */
export function physicalRoot(root) {
  try {
    return realpathSync(root);
  } catch {
    return undefined;
  }
}
const workspaceDirs = (root) =>
  readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name));

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const [command, target] = process.argv.slice(2);
  if (command === "register" && target) {
    const ws = realpathSync(target);
    register(ws);
    const audit = trustAudit(readFileSync(userConfigPath(), "utf8"), path.dirname(ws));
    for (const u of audit.unparsed) console.error(`UNPARSED line ${u.line}: ${u.text}`);
    const level = audit.workspaces[ws];
    if (level !== "untrusted" || audit.unparsed.length) {
      console.error(`workspace trust is ${level ?? "missing"} after registration`);
      process.exit(1);
    }
  } else if (command === "check" && target) {
    const root = physicalRoot(target);
    if (!root) {
      console.log(`WORKSPACE ROOT MISSING ${target}`);
      process.exit(1);
    }
    const problems = trustProblems(
      readFileSync(userConfigPath(), "utf8"),
      root,
      workspaceDirs(root),
    );
    for (const p of problems) console.log(p);
    process.exit(problems.length ? 1 : 0);
  } else {
    console.error("usage: workspace-trust.mjs register <workspace> | check <workspace-root>");
    process.exit(2);
  }
}
