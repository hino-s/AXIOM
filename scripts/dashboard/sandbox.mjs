// Runs candidate-authored code (merged dashboard sources) only inside a rootless container with no
// network, a read-only root, no capabilities, an unprivileged user and only the given directory
// mounted read-only: the same isolation as scripts/verification/run-node-policy.mjs. The trusted
// side must never import or execute candidate code directly on the host.
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const image =
  "docker.io/library/node:24.22.1-bookworm@sha256:d862bb5d082c5ae0210ac07e8c0344cb8cf7bef6d78e9b8c50c179da923108ea";

/** Container arguments; kept pure for tests. */
export function sandboxArgs({ dir, args, env = {}, name }) {
  if (!dir.startsWith("/")) throw new Error("dir must be absolute");
  return [
    "run",
    "--rm",
    "--name",
    name,
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,size=16m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    "65534:65534",
    "--pids-limit",
    "64",
    "--memory",
    "512m",
    "--env",
    "HOME=/tmp",
    "--env",
    "NO_COLOR=1",
    ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
    "--volume",
    `${dir}:/work:ro,Z`,
    "--workdir",
    "/work",
    image,
    "node",
    ...args,
  ];
}

/**
 * Makes the mount source readable by the container user. Uses lstat and never follows links: a
 * symlink or any non-regular file (which candidate commits can contain) is refused, so preparing
 * the mount can never change files outside `dir` on the host.
 */
export function prepareMountSource(path) {
  const s = lstatSync(path);
  if (s.isSymbolicLink()) throw new Error(`sandbox input contains a symlink: ${path}`);
  if (!s.isDirectory() && !s.isFile())
    throw new Error(`sandbox input contains a special file: ${path}`);
  chmodSync(path, s.isDirectory() ? 0o755 : 0o644);
  if (s.isDirectory()) for (const entry of readdirSync(path)) prepareMountSource(join(path, entry));
}

/** Runs `node <args>` in /work (= dir, read-only). Returns { ok, stdout }. */
export function runInSandbox({ dir, args, env, timeoutMs = 120_000 }) {
  prepareMountSource(dir);
  const name = `axiom-dashboard-check-${process.pid}-${Date.now()}`;
  try {
    const stdout = execFileSync("podman", sandboxArgs({ dir, args, env, name }), {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout };
  } catch (error) {
    return { ok: false, stdout: String(error.stdout ?? "") };
  } finally {
    try {
      execFileSync("podman", ["rm", "-f", "--ignore", name], { stdio: "ignore", timeout: 10_000 });
    } catch {}
  }
}
