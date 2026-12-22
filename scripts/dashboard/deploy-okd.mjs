// Deploys the AXIOM dashboard (lab project, dashboard/) to OKD — trusted side only.
//   node scripts/dashboard/deploy-okd.mjs [--sha <40-hex>] [--snapshot-only]
// Only a SHA that the Watcher recorded as a confirmed, verified merge can be deployed. Before
// deploying, the snapshot is checked with that SHA's own parseSnapshot and the app is started
// locally (canary). After the rollout, /healthz must report the deployed SHA, otherwise the
// rollout is undone and the script exits 1.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";

export const app = "axiom-dashboard";
export const namespace = "hino-s-apps";
export const routeHost = `${app}-${namespace}.apps.sno.192.168.0.252.nip.io`;

/** The remote (oc host) script; idempotent. Values are fixed identifiers or a checked SHA. */
export function remoteScript({ sha, archive, snapshot, snapshotOnly }) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("sha must be 40 hex characters");
  const n = `-n ${namespace}`;
  const l = `-l app=${app},axiom.managed=true`;
  const lines = [
    "set -euo pipefail",
    `oc create configmap ${app}-snapshot ${n} --from-file=snapshot.json=${snapshot} --dry-run=client -o yaml | oc apply ${n} -f - >/dev/null`,
    `oc label configmap/${app}-snapshot ${n} app=${app} axiom.managed=true --overwrite >/dev/null`,
  ];
  if (!snapshotOnly)
    lines.push(
      `oc get bc/${app} ${n} >/dev/null 2>&1 || oc new-build ${n} --name=${app} --binary --image-stream=openshift/nodejs:22-ubi9 ${l} >/dev/null`,
      `oc start-build ${app} ${n} --from-archive=${archive} --wait >/dev/null`,
      `oc get deploy/${app} ${n} >/dev/null 2>&1 || { oc new-app ${n} --image-stream=${app}:latest --name=${app} ${l} >/dev/null; oc set volume deploy/${app} ${n} --add --name=snapshot --type=configmap --configmap-name=${app}-snapshot --mount-path=/data >/dev/null; }`,
      `oc set env deploy/${app} ${n} APP_SHA=${sha} SNAPSHOT_PATH=/data/snapshot.json PORT=8080 >/dev/null`,
      `oc get route/${app} ${n} >/dev/null 2>&1 || oc expose svc/${app} ${n} ${l} >/dev/null`,
      `oc rollout status deploy/${app} ${n} --timeout=300s`,
    );
  return lines.join("\n");
}

const sh = (cmd, args, options = {}) => execFileSync(cmd, args, { encoding: "utf8", ...options });

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const snapshotOnly = process.argv.includes("--snapshot-only");
  const root = resolve(import.meta.dirname, "../..");
  const config = `${process.env.HOME}/.config/axiom`;
  const ssh = [
    "-i",
    `${process.env.HOME}/.ssh/id_ed25519_okd`,
    "-o",
    "BatchMode=yes",
    "kenjiro@192.168.200.162",
  ];
  const work = mkdtempSync(`${config}/ref-check-deploy-`);
  try {
    // 1. Clone lab main read-only (token via GIT_CONFIG_* env, never argv).
    const token = readFileSync(`${config}/secrets/gitlab-watcher-read.token`, "utf8").trim();
    const projectPath = /^AXIOM_GITLAB_PROJECT_PATH=(.+)$/m.exec(
      readFileSync(`${config}/lab.env`, "utf8"),
    )[1];
    sh(
      "git",
      ["clone", "-q", "--bare", `http://127.0.0.1:8929/${projectPath}.git`, `${work}/repo.git`],
      {
        env: {
          ...process.env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}`,
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    const sha =
      arg("--sha") ?? sh("git", ["-C", `${work}/repo.git`, "rev-parse", "refs/heads/main"]).trim();
    // 2. Only verified, confirmed merges.
    const confirmed = sh("node", [`${root}/scripts/dashboard/merged-heads.mjs`]).split("\n");
    if (!confirmed.includes(sha))
      throw new Error(`${sha} is not a confirmed verified merge in the journal`);
    // 3. Build context: dashboard/ at that SHA plus a package.json for the Node S2I image.
    sh("mkdir", ["-p", `${work}/app`]);
    execFileSync("sh", [
      "-c",
      `git -C "$1/repo.git" archive "$2" dashboard | tar -x -C "$1/app"`,
      "sh",
      work,
      sha,
    ]);
    writeFileSync(
      `${work}/app/package.json`,
      JSON.stringify(
        { name: app, private: true, type: "module", scripts: { start: "node dashboard/main.ts" } },
        null,
        2,
      ) + "\n",
    );
    // 4. Snapshot, checked with this SHA's own parseSnapshot (contract test).
    sh("node", [`${root}/scripts/dashboard/snapshot.mjs`, "--out", `${work}/snapshot.json`]);
    writeFileSync(
      `${work}/check.ts`,
      `import { readFileSync } from "node:fs";\nimport { parseSnapshot } from "./app/dashboard/snapshot.ts";\nparseSnapshot(JSON.parse(readFileSync(process.argv[2], "utf8")));\n`,
    );
    sh("node", [`${work}/check.ts`, `${work}/snapshot.json`]);
    // 5. Local canary: the exact build context must serve /healthz with the SHA.
    const port = await new Promise((r) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const p = s.address().port;
        s.close(() => r(p));
      });
    });
    const child = spawn(process.execPath, ["dashboard/main.ts"], {
      cwd: `${work}/app`,
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        SNAPSHOT_PATH: `${work}/snapshot.json`,
        APP_SHA: sha,
      },
      stdio: "ignore",
    });
    try {
      let health;
      for (let i = 0; i < 50 && !health; i++) {
        health = await fetch(`http://127.0.0.1:${port}/healthz`)
          .then((r) => r.json())
          .catch(() => undefined);
        if (!health) await new Promise((r) => setTimeout(r, 100));
      }
      if (health?.appSha !== sha) throw new Error("local canary failed");
      if ((await fetch(`http://127.0.0.1:${port}/`)).status !== 200)
        throw new Error("local canary: / is not 200");
    } finally {
      child.kill();
    }
    // 6. Upload and roll out.
    sh("tar", ["-czf", `${work}/app.tgz`, "-C", `${work}/app`, "."]);
    const remote = `axiom-deploy/${sha}`;
    sh("ssh", [...ssh, `mkdir -p ~/${remote}`]);
    sh("ssh", [...ssh, `cat > ~/${remote}/app.tgz`], { input: readFileSync(`${work}/app.tgz`) });
    sh("ssh", [...ssh, `cat > ~/${remote}/snapshot.json`], {
      input: readFileSync(`${work}/snapshot.json`),
    });
    const script = remoteScript({
      sha,
      archive: `$HOME/${remote}/app.tgz`,
      snapshot: `$HOME/${remote}/snapshot.json`,
      snapshotOnly,
    });
    sh("ssh", [...ssh, "bash -s"], { input: script, stdio: ["pipe", "pipe", "pipe"] });
    if (snapshotOnly) {
      console.log(JSON.stringify({ snapshotOnly: true, sha }));
    } else {
      // 7. Post-deploy check through the public route; undo the rollout on failure.
      let health;
      for (let i = 0; i < 60 && health?.appSha !== sha; i++) {
        health = await fetch(`http://${routeHost}/healthz`)
          .then((r) => r.json())
          .catch(() => undefined);
        if (health?.appSha !== sha) await new Promise((r) => setTimeout(r, 2000));
      }
      const page = await fetch(`http://${routeHost}/`).catch(() => undefined);
      const api = await fetch(`http://${routeHost}/api/snapshot`).catch(() => undefined);
      const ok = health?.appSha === sha && page?.status === 200 && api?.status === 200;
      if (!ok) {
        sh("ssh", [...ssh, `oc rollout undo deploy/${app} -n ${namespace}`]);
        throw new Error(
          `post-deploy check failed (healthz ${JSON.stringify(health)}, / ${page?.status}, api ${api?.status}); rollout undone`,
        );
      }
      console.log(
        JSON.stringify({
          deployed: sha,
          url: `http://${routeHost}/`,
          healthz: health,
          page: page.status,
          api: api.status,
        }),
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
