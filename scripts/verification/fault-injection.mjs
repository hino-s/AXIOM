// Experiment-only fault injection: replace a ticket's first submitted candidate with a known-bad
// one, so that the verification -> Rework -> autonomous retry -> new candidate -> merge path can be
// exercised deterministically. The verification itself is never touched.
//
// Active only when the instance sets AXIOM_FAULT_INJECTION_DIR (absolute, verifier-side, outside the
// Codex profile) and that directory holds `<ID>.first-candidate/` with files under the policy's
// allowed paths. It fires at most once per ticket: `<ID>.consumed` is created exclusively before
// any file is written, so a crash after the marker never injects twice.
//
// The workspace is writable by the sandboxed agent, while this code runs in the trusted hook. Every
// destination is checked before the marker is written: each existing path component under the
// workspace must be a real directory (no links), an existing destination must be a regular file
// (it is unlinked and recreated exclusively, never written through), and its real parent must lie
// inside the real workspace. Any violation refuses the injection without consuming it.
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

function listFiles(root, dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Fault candidate must not contain links: ${path}`);
    return entry.isDirectory()
      ? listFiles(root, path)
      : [relative(root, path).split(sep).join("/")];
  });
}

function lstatOrUndefined(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

function checkDestination(workspace, file) {
  const parts = file.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".."))
    throw new Error(`Fault destination is not a plain relative path: ${file}`);
  let current = workspace;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatOrUndefined(current);
    if (!stat) return;
    const last = index === parts.length - 1;
    if (stat.isSymbolicLink()) throw new Error(`Fault destination crosses a link: ${file}`);
    if (!last && !stat.isDirectory())
      throw new Error(`Fault destination parent is not a directory: ${file}`);
    if (last && !stat.isFile()) throw new Error(`Fault destination is not a regular file: ${file}`);
  }
}

/**
 * @returns {{ injected: false } | { injected: true, files: string[] }}
 */
export function injectFirstCandidate({
  faultDir,
  identifier,
  workspace,
  allowedPaths,
  now = new Date(),
}) {
  if (!faultDir) return { injected: false };
  if (!isAbsolute(faultDir)) throw new Error("AXIOM_FAULT_INJECTION_DIR must be absolute");
  if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(identifier)) throw new Error("Invalid ticket identifier");
  const source = join(faultDir, `${identifier}.first-candidate`);
  const sourceStat = lstatOrUndefined(source);
  if (!sourceStat) return { injected: false };
  if (!sourceStat.isDirectory()) throw new Error("Fault candidate must be a real directory");
  const files = listFiles(source).sort();
  const outside = files.filter((file) => !allowedPaths.includes(file));
  if (!files.length || outside.length)
    throw new Error(
      `Fault candidate must change only allowed paths: ${outside.join(", ") || "(empty)"}`,
    );
  const root = realpathSync(workspace);
  const marker = join(faultDir, `${identifier}.consumed`);
  if (existsSync(marker)) return { injected: false };
  for (const file of files) checkDestination(root, file);
  try {
    writeFileSync(marker, `${now.toISOString()}\n`, { flag: "wx" });
  } catch (error) {
    if (error?.code === "EEXIST") return { injected: false };
    throw error;
  }
  for (const file of files) {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    checkDestination(root, file);
    if (!(realpathSync(dirname(destination)) + sep).startsWith(root + sep))
      throw new Error(`Fault destination escapes the workspace: ${file}`);
    if (lstatOrUndefined(destination)) unlinkSync(destination);
    copyFileSync(join(source, file), destination, constants.COPYFILE_EXCL);
  }
  return { injected: true, files };
}
