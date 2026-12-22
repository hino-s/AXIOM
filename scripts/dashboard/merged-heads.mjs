// Prints the merged heads the Watcher recorded as confirmed (one SHA per line), read-only.
// Each confirmed merge observation is created only after a passed verdict for that head.
import { createRequire } from "node:module";
import { resolve } from "node:path";

export function confirmedHeads(rows) {
  const heads = new Set();
  for (const row of rows) {
    try {
      const body = JSON.parse(row.body);
      if (body.state === "confirmed" && /^[0-9a-f]{40}$/.test(body.mergedHead))
        heads.add(body.mergedHead);
    } catch {}
  }
  return [...heads];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = resolve(import.meta.dirname, "../..");
  const Database = createRequire(`${root}/watcher/package.json`)("better-sqlite3");
  const db = new Database(`${root}/data/watcher/watcher.db`, {
    readonly: true,
    fileMustExist: true,
  });
  const rows = db
    .prepare("select body from task_events where type = 'gitlab_merge_observed'")
    .all();
  console.log(confirmedHeads(rows).join("\n"));
}
