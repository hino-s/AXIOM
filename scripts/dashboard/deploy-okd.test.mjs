import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  checkSha,
  remoteApplyScript,
  remoteBuildScript,
  remoteStateScript,
  routeHost,
} from "./deploy-okd.mjs";
import { confirmedHeads } from "./merged-heads.mjs";
import { image, prepareMountSource, runInSandbox, sandboxArgs } from "./sandbox.mjs";

const sha = "cdcffcfda620bf7174fb46ed5e6a67819bbdea83";
const pinned = `image-registry.openshift-image-registry.svc:5000/hino-s-apps/axiom-dashboard@sha256:${"a".repeat(64)}`;
const ocLines = (script) => script.split("\n").filter((l) => /(^|[\s(|$])oc /.test(l));

test("only confirmed observations with a full SHA count as deployable heads", () => {
  const rows = [
    { body: JSON.stringify({ state: "confirmed", mergedHead: sha }) },
    { body: JSON.stringify({ state: "pending", mergedHead: "a".repeat(40) }) },
    { body: JSON.stringify({ state: "confirmed", mergedHead: "short" }) },
    { body: "{broken" },
    { body: JSON.stringify({ state: "confirmed", mergedHead: sha }) },
  ];
  assert.deepEqual(confirmedHeads(rows), [sha]);
});

test("every oc command stays in hino-s-apps and nothing is deleted or escalated", () => {
  const scripts = [
    remoteStateScript(),
    remoteBuildScript({ archive: "$HOME/a.tgz", snapshot: "$HOME/s.json", snapshotOnly: false }),
    remoteApplyScript({ image: pinned, sha }),
  ];
  for (const s of scripts) {
    for (const line of ocLines(s)) assert.match(line, /-n hino-s-apps/, line);
    assert.doesNotMatch(s, /\b(delete|adm|policy|rollout undo)\b/);
  }
  assert.equal(routeHost, "axiom-dashboard-hino-s-apps.apps.sno.192.168.0.252.nip.io");
});

test("image and APP_SHA change in one paused rollout with image triggers off; pods report image IDs", () => {
  const s = remoteApplyScript({ image: pinned, sha });
  const order = [
    "--manual",
    "rollout pause",
    "set image",
    `APP_SHA=${sha}`,
    "rollout resume",
    "rollout status",
    "imageID",
  ];
  let at = -1;
  for (const marker of order) {
    const i = s.indexOf(marker, at + 1);
    assert.ok(i > at, `${marker} out of order`);
    at = i;
  }
  assert.match(s, /oc create deployment axiom-dashboard -n hino-s-apps --image=image-registry/);
});

test("unpinned images and malformed SHAs are refused before any script is built", () => {
  assert.throws(
    () => remoteApplyScript({ image: "axiom-dashboard:latest", sha }),
    /pinned by digest/,
  );
  assert.throws(
    () => remoteApplyScript({ image: pinned, sha: "main; rm -rf ~" }),
    /40 lowercase hex/,
  );
  assert.throws(() => checkSha(sha.toUpperCase()), /40 lowercase hex/);
  assert.equal(checkSha(sha), sha);
});

test("snapshot-only touches just the ConfigMap; a build prints the produced digest", () => {
  const only = remoteBuildScript({ archive: "x", snapshot: "y", snapshotOnly: true });
  assert.doesNotMatch(only, /start-build|set env|rollout/);
  assert.match(only, /configmap axiom-dashboard-snapshot/);
  const build = remoteBuildScript({ archive: "x", snapshot: "y", snapshotOnly: false });
  assert.match(build, /start-build axiom-dashboard -n hino-s-apps --from-archive=x --wait -o name/);
  assert.match(build, /imageDigest/);
});

test("candidate code runs only in an isolated container: no network, read-only, no capabilities, one ro mount", () => {
  const args = sandboxArgs({ dir: "/tmp/ctx", args: ["/work/probe.mjs", sha], name: "n" });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value("--network"), "none");
  assert.ok(args.includes("--read-only"));
  assert.equal(value("--cap-drop"), "ALL");
  assert.equal(value("--security-opt"), "no-new-privileges");
  assert.equal(value("--user"), "65534:65534");
  assert.deepEqual(
    args.filter((a, i) => args[i - 1] === "--volume"),
    ["/tmp/ctx:/work:ro,Z"],
  );
  assert.equal(args.at(-4), image);
  assert.match(image, /@sha256:[0-9a-f]{64}$/);
  assert.throws(() => sandboxArgs({ dir: "relative", args: [], name: "n" }), /absolute/);
});

test("preparing the mount refuses symlinks without touching their targets", () => {
  const base = mkdtempSync(join(tmpdir(), "sbx-"));
  const outside = join(base, "outside.txt");
  writeFileSync(outside, "secret");
  chmodSync(outside, 0o600);
  mkdirSync(join(base, "ctx/app"), { recursive: true });
  writeFileSync(join(base, "ctx/app/ok.ts"), "export {};\n");
  symlinkSync(outside, join(base, "ctx/app/link"));
  let refused = false;
  try {
    prepareMountSource(join(base, "ctx"));
  } catch (error) {
    refused = /symlink/.test(String(error));
  }
  // Checked independently of the refusal: the link target must never be chmod-ed.
  assert.equal(statSync(outside).mode & 0o777, 0o600);
  assert.ok(refused, "symlink was not refused");
  assert.throws(() => runInSandbox({ dir: join(base, "ctx"), args: ["-e", "0"] }), /symlink/);
});
