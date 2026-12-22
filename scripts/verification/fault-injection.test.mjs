import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { injectFirstCandidate } from "./fault-injection.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "fault-injection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const faultDir = join(root, "faults");
  const workspace = join(root, "ws");
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src/x.ts"), "agent version\n");
  const candidate = join(faultDir, "AXL-1.first-candidate", "src");
  mkdirSync(candidate, { recursive: true });
  writeFileSync(join(candidate, "x.ts"), "known-bad version\n");
  const args = {
    faultDir,
    identifier: "AXL-1",
    workspace,
    allowedPaths: ["src/x.ts", "src/x.test.ts"],
  };
  return { root, faultDir, workspace, candidate, args };
}

test("without a fault directory or a prepared candidate nothing is injected", (t) => {
  const { workspace, args } = fixture(t);
  assert.deepEqual(injectFirstCandidate({ ...args, faultDir: undefined }), { injected: false });
  assert.deepEqual(injectFirstCandidate({ ...args, identifier: "AXL-2" }), { injected: false });
  assert.equal(readFileSync(join(workspace, "src/x.ts"), "utf8"), "agent version\n");
});

test("the prepared candidate replaces the agent's files exactly once", (t) => {
  const { workspace, faultDir, args } = fixture(t);
  assert.deepEqual(injectFirstCandidate(args), { injected: true, files: ["src/x.ts"] });
  assert.equal(readFileSync(join(workspace, "src/x.ts"), "utf8"), "known-bad version\n");
  writeFileSync(join(workspace, "src/x.ts"), "agent fix\n");
  assert.deepEqual(
    injectFirstCandidate(args),
    { injected: false },
    "the second submission is the agent's own",
  );
  assert.equal(readFileSync(join(workspace, "src/x.ts"), "utf8"), "agent fix\n");
  assert.match(readFileSync(join(faultDir, "AXL-1.consumed"), "utf8"), /^\d{4}-/);
});

test("a candidate touching a path outside the policy is refused before anything is consumed", (t) => {
  const { candidate, faultDir, args } = fixture(t);
  writeFileSync(join(candidate, "..", "package.json"), "{}");
  assert.throws(() => injectFirstCandidate(args), /only allowed paths: package\.json/);
  assert.throws(() => readFileSync(join(faultDir, "AXL-1.consumed")), /ENOENT/);
});

test("destination links planted in the workspace are refused before anything is consumed", (t) => {
  // The workspace is writable by the sandboxed agent; the hook runs outside the sandbox.
  for (const plant of ["file-link", "dir-link"]) {
    const { root, workspace, faultDir, args } = fixture(t);
    const outsideFile = join(root, "outside-secret.txt");
    writeFileSync(outsideFile, "must stay\n");
    if (plant === "file-link") {
      rmSync(join(workspace, "src/x.ts"));
      symlinkSync(outsideFile, join(workspace, "src/x.ts"));
    } else {
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      rmSync(join(workspace, "src"), { recursive: true });
      symlinkSync(elsewhere, join(workspace, "src"));
    }
    assert.throws(() => injectFirstCandidate(args), /crosses a link/, plant);
    assert.equal(readFileSync(outsideFile, "utf8"), "must stay\n", plant);
    assert.throws(() => readFileSync(join(faultDir, "AXL-1.consumed")), /ENOENT/, plant);
    assert.throws(() => readFileSync(join(root, "elsewhere/x.ts")), /ENOENT/, plant);
  }
});

test("a destination that is a directory is refused without consuming the injection", (t) => {
  const { workspace, faultDir, args } = fixture(t);
  rmSync(join(workspace, "src/x.ts"));
  mkdirSync(join(workspace, "src/x.ts"));
  assert.throws(() => injectFirstCandidate(args), /not a regular file/);
  assert.throws(() => readFileSync(join(faultDir, "AXL-1.consumed")), /ENOENT/);
});

test("links in the candidate and a relative fault directory are refused", (t) => {
  const { candidate, args, root } = fixture(t);
  assert.throws(() => injectFirstCandidate({ ...args, faultDir: "faults" }), /absolute/);
  symlinkSync(join(root, "elsewhere"), join(candidate, "x.test.ts"));
  assert.throws(() => injectFirstCandidate(args), /must not contain links/);
});
