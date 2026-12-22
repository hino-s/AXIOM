// Runs inside the sandbox (/work = build context with app/, snapshot.json, probe.mjs): checks the
// snapshot with the app's own parseSnapshot, starts app/dashboard/main.ts and probes /healthz and /.
// A smoke check against accidental breakage, not an adversarial verdict (the candidate code runs in
// the same container); the post-deploy check on OKD decides.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const [sha] = process.argv.slice(2);
const { parseSnapshot } = await import("/work/app/dashboard/snapshot.ts");
parseSnapshot(JSON.parse(readFileSync("/work/snapshot.json", "utf8")));
const child = spawn(process.execPath, ["/work/app/dashboard/main.ts"], {
  env: { PORT: "18080", SNAPSHOT_PATH: "/work/snapshot.json", APP_SHA: sha, HOME: "/tmp" },
  stdio: "ignore",
});
try {
  let health;
  for (let i = 0; i < 50 && !health; i++) {
    health = await fetch("http://127.0.0.1:18080/healthz")
      .then((r) => r.json())
      .catch(() => undefined);
    if (!health) await new Promise((r) => setTimeout(r, 100));
  }
  const page = await fetch("http://127.0.0.1:18080/").catch(() => undefined);
  console.log(JSON.stringify({ healthSha: health?.appSha ?? null, page: page?.status ?? null }));
} finally {
  child.kill();
}
