import assert from "node:assert/strict";
import { test } from "node:test";

import { remoteScript, routeHost } from "./deploy-okd.mjs";
import { confirmedHeads } from "./merged-heads.mjs";

const sha = "cdcffcfda620bf7174fb46ed5e6a67819bbdea83";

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

test("the remote script stays inside hino-s-apps, labels what it creates and pins the SHA", () => {
  const s = remoteScript({
    sha,
    archive: "$HOME/a.tgz",
    snapshot: "$HOME/s.json",
    snapshotOnly: false,
  });
  for (const line of s.split("\n").filter((l) => l.startsWith("oc ") || l.includes(" oc ")))
    assert.match(line, /-n hino-s-apps/, line);
  assert.match(s, /APP_SHA=cdcffcfda620bf7174fb46ed5e6a67819bbdea83 /);
  assert.match(s, /new-build .*-l app=axiom-dashboard,axiom.managed=true/);
  assert.match(s, /rollout status deploy\/axiom-dashboard/);
  assert.doesNotMatch(s, /\b(delete|adm|policy)\b/);
  assert.equal(routeHost, "axiom-dashboard-hino-s-apps.apps.sno.192.168.0.252.nip.io");
});

test("snapshot-only touches just the ConfigMap; a malformed SHA is refused", () => {
  const s = remoteScript({ sha, archive: "x", snapshot: "y", snapshotOnly: true });
  assert.doesNotMatch(s, /start-build|set env|rollout/);
  assert.match(s, /configmap axiom-dashboard-snapshot/);
  assert.throws(
    () => remoteScript({ sha: "main; rm -rf ~", archive: "x", snapshot: "y", snapshotOnly: false }),
    /40 hex/,
  );
});
