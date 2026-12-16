import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Publishes a receipt into the trusted Watcher inbox exactly once. A second publication with the
// same name succeeds only when the contents are identical, so retries stay idempotent.
export function publishReceipt(inbox, name, value) {
  if (!/^[\w.-]+$/.test(name)) throw new Error("Invalid receipt name");
  const file = join(inbox, name + ".json");
  const temporary = file + "." + randomUUID() + ".tmp";
  const contents = JSON.stringify(value) + "\n";
  writeFileSync(temporary, contents, { flag: "wx", mode: 0o640 });
  try {
    linkSync(temporary, file);
  } catch (error) {
    if (error.code !== "EEXIST" || readFileSync(file, "utf8") !== contents) {
      throw new Error("The trusted inbox already contains a conflicting receipt");
    }
  } finally {
    unlinkSync(temporary);
  }
}
