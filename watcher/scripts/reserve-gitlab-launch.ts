import { lstatSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { createDatabase } from "../src/persistence/database.ts";
import { reserveGitLabLaunch } from "../src/persistence/gitlab-journal.ts";
import { taskIdFor } from "../src/persistence/store.ts";

const [path, service] = process.argv.slice(2);
const identifier = basename(process.cwd());
if (
  !path ||
  !isAbsolute(path) ||
  !lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
  !service ||
  !/^[\w-]+$/.test(service) ||
  !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(identifier)
)
  throw new Error(
    "Expected an existing absolute Watcher DB path, service name, and Linear workspace",
  );

const database = createDatabase(path);
try {
  const attempt = reserveGitLabLaunch(database.db, taskIdFor(service, identifier));
  if (attempt === undefined) {
    console.error("No authorized GitLab launch slot");
    process.exitCode = 1;
  }
} finally {
  database.close();
}
