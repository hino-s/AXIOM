// Per-instance GitLab binding. Each Symphony instance works on its own GitLab project with its own
// project-scoped tokens. The binding comes from a trusted file <AXIOM_GITLAB_SERVICES_DIR>/<service>.env
// (operator-owned, outside the repository) holding only the keys below. When that directory is
// configured, every service needs its own file; without it (single-project mode) only the service
// named by AXIOM_SERVICE may run, with the AXIOM_GITLAB_* values of lab.env. No service may ever
// fall back to another instance's project or tokens.
import { readdirSync, readFileSync } from "node:fs";

export const BINDING_KEYS = [
  "AXIOM_GITLAB_PROJECT_ID",
  "AXIOM_GITLAB_PROJECT_PATH",
  "AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE",
  "AXIOM_GITLAB_READ_TOKEN_FILE",
  "AXIOM_GITLAB_GATE_TOKEN_FILE",
] as const;

const servicePattern = /^[a-z0-9][a-z0-9-]*$/;

/** Parses a binding file: exactly the binding keys, each once, absolute token paths. */
export function parseGitLabBinding(text: string): Record<(typeof BINDING_KEYS)[number], string> {
  const values: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Z0-9_]+)=(\S+)$/.exec(line);
    if (!match) throw new Error("GitLab binding: malformed line");
    const [, key, value] = match;
    if (!(BINDING_KEYS as readonly string[]).includes(key!))
      throw new Error(`GitLab binding: key ${key} is not allowed`);
    if (key! in values) throw new Error(`GitLab binding: duplicate ${key}`);
    values[key!] = value!;
  }
  for (const key of BINDING_KEYS)
    if (!(key in values)) throw new Error(`GitLab binding: missing ${key}`);
  const id = Number(values.AXIOM_GITLAB_PROJECT_ID);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("GitLab binding: bad project id");
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(values.AXIOM_GITLAB_PROJECT_PATH!))
    throw new Error("GitLab binding: bad project path");
  for (const key of BINDING_KEYS.filter((k) => k.endsWith("_FILE")))
    if (!values[key]!.startsWith("/")) throw new Error(`GitLab binding: ${key} must be absolute`);
  return values as Record<(typeof BINDING_KEYS)[number], string>;
}

/**
 * Returns the environment for work on behalf of `service`: the input environment with
 * AXIOM_SERVICE set to the service and the GitLab binding of that service applied.
 */
export function gitLabEnvFor(
  env: Record<string, string | undefined>,
  service: string,
  readFile: (path: string) => string | undefined,
): Record<string, string | undefined> {
  if (!servicePattern.test(service)) throw new Error("GitLab binding: bad service name");
  const directory = env.AXIOM_GITLAB_SERVICES_DIR;
  if (directory !== undefined && !directory.startsWith("/"))
    throw new Error("GitLab binding: AXIOM_GITLAB_SERVICES_DIR must be absolute");
  if (directory) {
    // With a bindings directory every service needs its own file, including the one named in
    // lab.env: a missing file must never fall back to the environment's (another project's) values.
    const text = readFile(`${directory}/${service}.env`);
    if (text === undefined) throw new Error(`GitLab binding: no binding for service ${service}`);
    return { ...env, ...parseGitLabBinding(text), AXIOM_SERVICE: service };
  }
  // Single-project mode (no bindings directory): only the service named in the environment.
  if (service === env.AXIOM_SERVICE) return { ...env };
  // No GitLab binding configured at all (a deployment without the GitLab trust boundary). Any
  // leftover project or token setting means a GitLab-bound deployment: refuse rather than hand
  // those values to an unnamed service.
  const gitLabKeys = Object.keys(env).filter(
    (key) =>
      key.startsWith("AXIOM_GITLAB_") && key !== "AXIOM_GITLAB_INSTANCE" && env[key] !== undefined,
  );
  if (env.AXIOM_SERVICE === undefined && gitLabKeys.length === 0)
    return { ...env, AXIOM_SERVICE: service };
  throw new Error(`GitLab binding: no binding for service ${service}`);
}

/**
 * Every valid binding in the bindings directory, keyed by project id. Invalid or unreadable files
 * are reported and skipped (the services they name refuse to run anyway); two bindings for the
 * same project are both dropped, since their tokens would be ambiguous.
 */
export function listGitLabBindings(
  directory: string | undefined,
  report: (message: string) => void = () => {},
): Map<number, Record<(typeof BINDING_KEYS)[number], string>> {
  const result = new Map<number, Record<(typeof BINDING_KEYS)[number], string>>();
  if (!directory?.startsWith("/")) return result;
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".env"));
  } catch {
    report(`GitLab bindings directory could not be read`);
    return result;
  }
  const duplicated = new Set<number>();
  for (const name of names.sort()) {
    try {
      const binding = parseGitLabBinding(readFileSync(`${directory}/${name}`, "utf8"));
      const id = Number(binding.AXIOM_GITLAB_PROJECT_ID);
      if (result.has(id)) duplicated.add(id);
      result.set(id, binding);
    } catch (error) {
      report(`GitLab binding ${name} ignored: ${error instanceof Error ? error.message : "error"}`);
    }
  }
  for (const id of duplicated) {
    report(`GitLab bindings for project ${id} are ambiguous; ignored`);
    result.delete(id);
  }
  return result;
}

/** Reads a binding file; undefined when it does not exist (any other error propagates). */
export function readBindingFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Service part of a task id ("axiom-self:AXL-40" -> "axiom-self"). */
export function serviceOfTask(taskId: string): string {
  const match = /^([a-z0-9][a-z0-9-]*):[A-Z][A-Z0-9]*-[0-9]+$/.exec(taskId);
  if (!match) throw new Error("GitLab binding: bad task id");
  return match[1]!;
}
