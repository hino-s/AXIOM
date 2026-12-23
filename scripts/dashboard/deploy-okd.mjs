// Deploys the AXIOM dashboard (lab project, dashboard/) to OKD — trusted side only.
//   node scripts/dashboard/deploy-okd.mjs --sha <40-hex> [--snapshot-only]
// Rules:
// - only a SHA the Watcher recorded as a confirmed (verified) merge is deployed;
// - candidate-authored code never runs on the host: the snapshot contract check and the local
//   canary run in a rootless container without network or secrets (sandbox.mjs);
// - image and APP_SHA are applied in one rollout with image triggers off; the running pods must use
//   the image digest this build produced and the public /healthz must report the SHA, otherwise the
//   previous image and APP_SHA are restored (and checked) and the script exits 1.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { runInSandbox } from "./sandbox.mjs";

export const app = "axiom-dashboard";
export const namespace = "hino-s-apps";
export const routeHost = `${app}-${namespace}.apps.sno.192.168.0.252.nip.io`;
const shaPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const n = `-n ${namespace}`;
const labels = `-l app=${app},axiom.managed=true`;

export const checkSha = (sha) => {
  if (!shaPattern.test(sha)) throw new Error("sha must be 40 lowercase hex characters");
  return sha;
};

/** Prints the deployed image and APP_SHA as JSON ({} when nothing is deployed yet). */
export function remoteStateScript() {
  return [
    "set -euo pipefail",
    `if oc get deploy/${app} ${n} >/dev/null 2>&1; then`,
    `  img=$(oc get deploy/${app} ${n} -o jsonpath='{.spec.template.spec.containers[0].image}')`,
    `  sha=$(oc get deploy/${app} ${n} -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="APP_SHA")].value}')`,
    `  printf '{"image":"%s","sha":"%s"}\\n' "$img" "$sha"`,
    "else echo '{}'; fi",
  ].join("\n");
}

/** Updates the snapshot ConfigMap; with a build, also builds the archive and prints the digest. */
export function remoteBuildScript({ archive, snapshot, snapshotOnly }) {
  const lines = [
    "set -euo pipefail",
    `oc create configmap ${app}-snapshot ${n} --from-file=snapshot.json=${snapshot} --dry-run=client -o yaml | oc apply ${n} -f - >/dev/null`,
    `oc label configmap/${app}-snapshot ${n} app=${app} axiom.managed=true --overwrite >/dev/null`,
  ];
  if (!snapshotOnly)
    lines.push(
      `oc get bc/${app} ${n} >/dev/null 2>&1 || oc new-build ${n} --name=${app} --binary --image-stream=openshift/nodejs:22-ubi9 ${labels} >/dev/null`,
      `build=$(oc start-build ${app} ${n} --from-archive=${archive} --wait -o name)`,
      `oc get "$build" ${n} -o jsonpath='{.status.output.to.imageDigest}'`,
    );
  return lines.join("\n");
}

/** Applies image + APP_SHA in a single rollout (creating the app on first use) and waits for it. */
export function remoteApplyScript({ image, sha }) {
  checkSha(sha);
  if (!/^[a-z0-9./:-]+@sha256:[0-9a-f]{64}$/.test(image))
    throw new Error("image must be pinned by digest");
  return [
    "set -euo pipefail",
    `if ! oc get deploy/${app} ${n} >/dev/null 2>&1; then`,
    `  oc create deployment ${app} ${n} --image=${image} --port=8080 >/dev/null`,
    `  oc label deploy/${app} ${n} app=${app} axiom.managed=true --overwrite >/dev/null`,
    `  oc set volume deploy/${app} ${n} --add --name=snapshot --type=configmap --configmap-name=${app}-snapshot --mount-path=/data >/dev/null`,
    `  oc set env deploy/${app} ${n} APP_SHA=${sha} SNAPSHOT_PATH=/data/snapshot.json PORT=8080 >/dev/null`,
    "else",
    `  oc set triggers deploy/${app} ${n} --manual >/dev/null`,
    `  oc rollout pause deploy/${app} ${n} >/dev/null 2>&1 || true`,
    `  oc set image deploy/${app} ${n} ${app}=${image} >/dev/null`,
    `  oc set env deploy/${app} ${n} APP_SHA=${sha} SNAPSHOT_PATH=/data/snapshot.json PORT=8080 >/dev/null`,
    `  oc rollout resume deploy/${app} ${n} >/dev/null`,
    "fi",
    `oc get svc/${app} ${n} >/dev/null 2>&1 || oc expose deploy/${app} ${n} --port=8080 ${labels} >/dev/null`,
    `oc get route/${app} ${n} >/dev/null 2>&1 || oc expose svc/${app} ${n} ${labels} >/dev/null`,
    `oc rollout status deploy/${app} ${n} --timeout=300s >/dev/null`,
    `sel=$(oc get deploy/${app} ${n} -o go-template='{{range $k, $v := .spec.selector.matchLabels}}{{$k}}={{$v}},{{end}}')`,
    `oc get pods ${n} -l "\${sel%,}" --field-selector=status.phase=Running -o jsonpath='{range .items[*]}{.status.containerStatuses[0].imageID}{"\\n"}{end}'`,
  ].join("\n");
}

const sh = (cmd, args, options = {}) => execFileSync(cmd, args, { encoding: "utf8", ...options });

async function publicSha(expected, tries) {
  let health;
  for (let i = 0; i < tries && health?.appSha !== expected; i++) {
    health = await fetch(`http://${routeHost}/healthz`)
      .then((r) => r.json())
      .catch(() => undefined);
    if (health?.appSha !== expected) await new Promise((r) => setTimeout(r, 2000));
  }
  return health?.appSha;
}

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
  // The OKD login shell prints login banners/warnings on stdout; keep only what follows the marker.
  const marker = "@@axiom-dashboard-output@@";
  const remote = (script) => {
    const out = sh("ssh", [...ssh, "bash -s"], {
      input: script.replace("set -euo pipefail", `set -euo pipefail\necho ${marker}`),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const at = out.lastIndexOf(marker);
    if (at < 0) throw new Error("remote script produced no output marker");
    return out.slice(at + marker.length).trim();
  };
  // A per-run remote directory: a concurrent snapshot refresh and redeploy never share files.
  const runId = `${process.pid}-${Date.now()}`;
  const remoteDir = () => `axiom-deploy/${sha}-${runId}`;
  // The deployed state is recorded first: it is the restore target, and --snapshot-only refreshes
  // the data of exactly the deployed SHA (checked with that SHA's own parseSnapshot).
  const previous = JSON.parse(remote(remoteStateScript()));
  const sha = checkSha(arg("--sha") ?? (snapshotOnly ? (previous.sha ?? "") : ""));
  if (snapshotOnly && sha !== previous.sha)
    throw new Error("--snapshot-only refreshes the deployed SHA only");
  const work = mkdtempSync(`${tmpdir()}/axiom-dashboard-deploy-`);
  try {
    // 1. Only verified, confirmed merges.
    const confirmed = sh("node", [`${root}/scripts/dashboard/merged-heads.mjs`]).split("\n");
    if (!confirmed.includes(sha))
      throw new Error(`${sha} is not a confirmed verified merge in the journal`);
    // 2. Build context: dashboard/ at that SHA (read-only clone; token via GIT_CONFIG_* env only).
    const token = readFileSync(`${config}/secrets/gitlab-watcher-read.token`, "utf8").trim();
    const basic = Buffer.from(`oauth2:${token}`).toString("base64");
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
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    mkdirSync(`${work}/ctx/app`, { recursive: true });
    execFileSync("sh", [
      "-c",
      `git -C "$1/repo.git" archive "$2" dashboard | tar -x -C "$1/ctx/app"`,
      "sh",
      work,
      sha,
    ]);
    writeFileSync(
      `${work}/ctx/app/package.json`,
      JSON.stringify(
        { name: app, private: true, type: "module", scripts: { start: "node dashboard/main.ts" } },
        null,
        2,
      ) + "\n",
    );
    // 3. Snapshot (trusted code), then contract check + canary of the candidate code in the sandbox.
    sh("node", [`${root}/scripts/dashboard/snapshot.mjs`, "--out", `${work}/ctx/snapshot.json`]);
    copyFileSync(`${root}/scripts/dashboard/canary-probe.mjs`, `${work}/ctx/probe.mjs`);
    const canary = runInSandbox({ dir: `${work}/ctx`, args: ["/work/probe.mjs", sha] });
    let result;
    try {
      result = JSON.parse(canary.stdout.trim().split("\n").at(-1));
    } catch {}
    if (!canary.ok || result?.healthSha !== sha || result?.page !== 200)
      throw new Error(
        `sandboxed canary failed: ${JSON.stringify(result ?? canary.stdout.slice(-300))}`,
      );
    // 4. Upload and build (snapshot-only: just the snapshot).
    sh("ssh", [...ssh, `mkdir -p ~/${remoteDir()}`]);
    if (!snapshotOnly) {
      sh("tar", ["-czf", `${work}/app.tgz`, "-C", `${work}/ctx/app`, "."]);
      sh("ssh", [...ssh, `cat > ~/${remoteDir()}/app.tgz`], {
        input: readFileSync(`${work}/app.tgz`),
      });
    }
    sh("ssh", [...ssh, `cat > ~/${remoteDir()}/snapshot.json`], {
      input: readFileSync(`${work}/ctx/snapshot.json`),
    });
    const digest = remote(
      remoteBuildScript({
        archive: `$HOME/${remoteDir()}/app.tgz`,
        snapshot: `$HOME/${remoteDir()}/snapshot.json`,
        snapshotOnly,
      }),
    );
    if (snapshotOnly) {
      console.log(JSON.stringify({ snapshotOnly: true, sha }));
    } else {
      if (!digestPattern.test(digest))
        throw new Error(`build produced no image digest: ${digest.slice(0, 120)}`);
      const image = `image-registry.openshift-image-registry.svc:5000/${namespace}/${app}@${digest}`;
      // 5. Apply in one rollout; check the pods' image digest and the public SHA; restore on failure.
      let failure;
      try {
        const imageIds = remote(remoteApplyScript({ image, sha })).split("\n").filter(Boolean);
        if (!imageIds.length || !imageIds.every((id) => id.endsWith(digest)))
          failure = `running pods do not use ${digest}: ${imageIds.join(", ")}`;
        else if ((await publicSha(sha, 60)) !== sha)
          failure = "public /healthz does not report the deployed SHA";
        else if (
          (await fetch(`http://${routeHost}/`)).status !== 200 ||
          (await fetch(`http://${routeHost}/api/snapshot`)).status !== 200
        )
          failure = "/ or /api/snapshot is not 200";
      } catch (error) {
        failure = `rollout failed: ${String(error.message).split("\n")[0]}`;
      }
      if (failure) {
        if (previous.image && shaPattern.test(previous.sha ?? "")) {
          let restored;
          try {
            remote(remoteApplyScript({ image: previous.image, sha: previous.sha }));
            restored = await publicSha(previous.sha, 60);
          } catch (error) {
            throw new Error(`${failure}; RESTORE FAILED: ${String(error.message).split("\n")[0]}`);
          }
          if (restored !== previous.sha)
            throw new Error(
              `${failure}; RESTORE NOT CONFIRMED (public /healthz reports ${restored})`,
            );
          throw new Error(`${failure}; restored ${previous.sha} (public /healthz confirmed)`);
        }
        throw new Error(
          previous.image
            ? `${failure}; NOT RESTORED: the previous deployment has no valid APP_SHA`
            : `${failure}; nothing to restore (first deployment: the failed version stays deployed)`,
        );
      }
      console.log(
        JSON.stringify({
          deployed: sha,
          image,
          url: `http://${routeHost}/`,
          previous: previous.sha ?? null,
        }),
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
    try {
      execFileSync("ssh", [...ssh, `rm -rf ~/${remoteDir()}`], {
        stdio: "ignore",
        timeout: 30_000,
      });
    } catch {}
  }
}
