import assert from "node:assert/strict";
import test from "node:test";
import {
  candidateProfile,
  codexProfileArgs,
  forbiddenRoots,
  permissionsConfigValue,
  PROFILE_ID,
} from "./profile.mjs";

const home = "/home/tester";

test("the profile allowlists no secret-bearing root or any of its ancestors", () => {
  const entries = Object.keys(candidateProfile(home).filesystem).filter((k) => k.startsWith("/"));
  for (const allowed of entries) {
    for (const forbidden of forbiddenRoots(home)) {
      const exposes = allowed === forbidden || forbidden.startsWith(`${allowed}/`);
      assert.equal(exposes, false, `${allowed} would expose ${forbidden}`);
    }
  }
});

test("the profile does not extend a built-in profile (which would re-open broad reads)", () => {
  assert.equal("extends" in candidateProfile(home), false);
});

test("workspace git metadata and agent config stay read-only", () => {
  const ws = candidateProfile(home).filesystem[":workspace_roots"];
  assert.equal(ws["."], "write");
  for (const p of [".git", ".codex", ".agents"]) assert.equal(ws[p], "read", p);
});

test("only the workspace and temp directories are writable", () => {
  const { filesystem } = candidateProfile(home);
  const writable = Object.entries(filesystem)
    .filter(([, v]) => v === "write")
    .map(([k]) => k);
  assert.deepEqual(writable.sort(), [":slash_tmp", ":tmpdir"]);
});

test("the command arguments define and select the same profile", () => {
  const args = codexProfileArgs(home);
  assert.equal(args.length, 4);
  assert.match(args[1], new RegExp(`^permissions=\\{"${PROFILE_ID}"=\\{`));
  assert.equal(args[3], `default_permissions="${PROFILE_ID}"`);
  assert.ok(permissionsConfigValue(home).includes(`"${home}/.codex/tmp"="read"`));
});
