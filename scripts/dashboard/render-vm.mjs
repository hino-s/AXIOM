// Renders the AXIOM dashboard page for the VM server (Experiment 11).
//  1. builds the trusted snapshot (scripts/dashboard/snapshot-v2.mjs);
//  2. picks the newest confirmed (verified and merged) head of lab project 1 that contains the v2
//     page (dashboard/v2/page.ts), from a cached read-only clone;
//  3. runs that candidate-authored code only inside the sandbox (no network, read-only, no
//     capabilities, uid 65534): renderPage(parseSnapshotV2(snapshot));
//  4. accepts the output only if it is a bounded HTML document that cannot run, load or navigate
//     (validatePage), and replaces
//     SITE/index.html atomically. On any failure the previous page stays (healthz turns stale).
//   SITE=<dir> node scripts/dashboard/render-vm.mjs
// Exit 0: rendered. Exit 3: no confirmed head with the v2 page yet. Exit 1: failed.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const pagePath = "dashboard/v2/page.ts";
export const maxPageBytes = 2 * 1024 * 1024;
// Trusted entry point placed next to the candidate's files inside the sandbox.
export const runnerSource = `import { readFileSync } from "node:fs";
import { parseSnapshotV2 } from "./dashboard/v2/snapshot.ts";
import { renderPage } from "./dashboard/v2/page.ts";
process.stdout.write(renderPage(parseSnapshotV2(JSON.parse(readFileSync("./snapshot.json", "utf8")))));
`;

/** Confirmed merged heads of one service, newest first (rows ordered by id ascending). */
export function confirmedHeadsOf(rows, service) {
  const heads = [];
  for (const row of rows) {
    if (!String(row.task_id).startsWith(`${service}:`)) continue;
    try {
      const body = JSON.parse(row.body);
      if (
        body.state === "confirmed" &&
        /^[0-9a-f]{40}$/.test(body.mergedHead) &&
        !heads.includes(body.mergedHead)
      )
        heads.push(body.mergedHead);
    } catch {}
  }
  return heads.reverse();
}

// CSP (default-src 'none') stops scripts, frames, objects and every subresource fetch, but not
// top-level navigation: a meta refresh or a link can still send viewers elsewhere with data in the
// URL. So the page may not contain elements that navigate, load or submit, and every URL-bearing
// attribute must be an in-page fragment ("#...").
const forbiddenElements =
  /<\s*(script|meta|link|base|iframe|frame|frameset|object|embed|applet|form|portal|svg|math|noscript|template)\b/i;
// URL attributes are found at every position without consuming values (a consumed quoted value
// could start inside text or another attribute and hide a real href behind it). Every occurrence
// must be followed directly by an in-page fragment; text that merely looks like one is refused too.
const urlAttribute =
  /(?<![\w:-])(href|xlink:href|src|srcset|action|formaction|ping|poster|data|background|cite|longdesc|manifest|codebase)[\t\n\f\r ]*=(?![\t\n\f\r ]*["']?#)/gi;

/** The page is accepted only as a bounded HTML document that cannot run, load or navigate. */
export function validatePage(output) {
  if (typeof output !== "string" || output.length === 0) return "empty output";
  if (Buffer.byteLength(output) > maxPageBytes) return "page too large";
  if (!/^\s*<!doctype html>/i.test(output)) return "not an HTML document";
  const element = forbiddenElements.exec(output);
  if (element) return `page contains a ${element[1].toLowerCase()} element`;
  const attribute = new RegExp(urlAttribute.source, "i").exec(output);
  if (attribute) return `page contains a ${attribute[1].toLowerCase()} that leaves the page`;
  // List-valued or beacon attributes with a value: refused whatever the value (defence in depth
  // beside CSP). Like urlAttribute this also refuses text such as "ping=" (fails closed), but plain
  // words ("ping test") pass; without a value these attributes cannot name a URL.
  const listed = /(?<![\w:-])(srcset|ping|attributionsrc)[\t\n\f\r ]*=/i.exec(output);
  if (listed) return `page contains a ${listed[1].toLowerCase()} attribute`;
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { runInSandbox } = await import("./sandbox.mjs");
  const root = resolve(import.meta.dirname, "../..");
  const config = join(process.env.HOME, ".config/axiom");
  const site = process.env.SITE;
  if (!site) throw new Error("SITE is required");
  const cache = join(process.env.HOME, ".local/share/axiom/dashboard");
  mkdirSync(site, { recursive: true });
  mkdirSync(cache, { recursive: true });

  const snapshotFile = join(cache, "snapshot.json");
  execFileSync(
    process.execPath,
    [join(root, "scripts/dashboard/snapshot-v2.mjs"), "--out", snapshotFile],
    { stdio: ["ignore", "ignore", "inherit"], timeout: 60_000 },
  );

  const Database = createRequire(`${root}/watcher/package.json`)("better-sqlite3");
  const db = new Database(`${root}/data/watcher/watcher.db`, {
    readonly: true,
    fileMustExist: true,
  });
  const heads = confirmedHeadsOf(
    db
      .prepare(
        "select task_id, body from task_events where type = 'gitlab_merge_observed' order by id",
      )
      .all(),
    "axiom-lab",
  );
  db.close();

  // Read-only cached clone of lab project 1 (the read token reaches git only via GIT_CONFIG_* env).
  const repo = join(cache, "lab.git");
  const git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  const has = (sha, path) => {
    try {
      git("cat-file", "-e", `${sha}:${path}`);
      return true;
    } catch {
      return false;
    }
  };
  if (
    heads.length &&
    !(() => {
      try {
        git("cat-file", "-e", `${heads[0]}^{commit}`);
        return true;
      } catch {
        return false;
      }
    })()
  ) {
    const token = readFileSync(join(config, "secrets/gitlab-watcher-read.token"), "utf8").trim();
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}`,
    };
    const url = "http://127.0.0.1:8929/root/trust-boundary-lab-axl-07b.git";
    if (!existsSync(repo))
      execFileSync("git", ["clone", "-q", "--bare", url, repo], {
        env,
        stdio: "ignore",
        timeout: 60_000,
      });
    else
      execFileSync("git", ["-C", repo, "fetch", "-q", url, "+refs/heads/main:refs/heads/main"], {
        env,
        stdio: "ignore",
        timeout: 60_000,
      });
  }
  const head = heads.find((sha) => has(sha, pagePath));
  if (!head) {
    console.error("no confirmed head of lab project 1 contains the v2 page yet");
    process.exit(3);
  }
  if (head !== heads[0])
    console.error(
      `newest confirmed head ${heads[0].slice(0, 12)} has no ${pagePath}; rendering with ${head.slice(0, 12)}`,
    );

  const work = mkdtempSync(join(tmpdir(), "axiom-dashboard-render-"));
  try {
    execFileSync(
      "sh",
      ["-c", `git -C "$1" archive "$2" dashboard/v2 | tar -x -C "$3"`, "sh", repo, head, work],
      { stdio: "ignore", timeout: 60_000 },
    );
    writeFileSync(join(work, "snapshot.json"), readFileSync(snapshotFile));
    writeFileSync(join(work, "render.mjs"), runnerSource);
    const { ok, stdout } = runInSandbox({ dir: work, args: ["render.mjs"], timeoutMs: 60_000 });
    const problem = ok ? validatePage(stdout) : "renderer failed";
    if (problem) {
      console.error(`page not replaced: ${problem} (dashboard ${head.slice(0, 12)})`);
      process.exit(1);
    }
    writeFileSync(join(site, ".index.html.tmp"), stdout);
    renameSync(join(site, ".index.html.tmp"), join(site, "index.html"));
    writeFileSync(join(site, ".dashboard-head"), head + "\n");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
