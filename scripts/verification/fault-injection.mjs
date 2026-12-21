// Experiment-only fault injection: replace a ticket's first submitted candidate with a known-bad
// one, so that the verification -> Rework -> autonomous retry -> new candidate -> merge path can be
// exercised deterministically. The verification itself is never touched.
//
// Active only when the instance sets AXIOM_FAULT_INJECTION_DIR (absolute, verifier-side, outside the
// Codex profile) and that directory holds `<ID>.first-candidate/` with files under the policy's
// allowed paths. It fires at most once per ticket: `<ID>.consumed` is created exclusively before
// any file is written, so a crash after the marker never injects twice.
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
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
  const source = join(faultDir, `${identifier}.first-candidate`);
  if (!existsSync(source) || !statSync(source).isDirectory()) return { injected: false };
  const files = listFiles(source).sort();
  const outside = files.filter((file) => !allowedPaths.includes(file));
  if (!files.length || outside.length)
    throw new Error(
      `Fault candidate must change only allowed paths: ${outside.join(", ") || "(empty)"}`,
    );
  try {
    writeFileSync(join(faultDir, `${identifier}.consumed`), `${now.toISOString()}\n`, {
      flag: "wx",
    });
  } catch (error) {
    if (error?.code === "EEXIST") return { injected: false };
    throw error;
  }
  for (const file of files) {
    mkdirSync(dirname(join(workspace, file)), { recursive: true });
    copyFileSync(join(source, file), join(workspace, file));
  }
  return { injected: true, files };
}
