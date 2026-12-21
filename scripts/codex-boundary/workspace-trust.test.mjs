import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import test from "node:test";
import { fingerprintText, register, withUntrusted, workspaceTrust } from "./workspace-trust.mjs";

const root = "/w/axiom-lab";
const base = `[plugins."pstack@cursor-plugins"]
enabled = true

[projects."/home/k/axiom"]
trust_level = "trusted"

[projects."${root}/AXL-1"]
trust_level = "trusted"
`;

test("registering adds an untrusted table, or downgrades only the workspace's own table", () => {
  const added = withUntrusted(base, `${root}/AXL-2`);
  assert.equal(workspaceTrust(added, root)[`${root}/AXL-2`], "untrusted");
  assert.equal(workspaceTrust(added, root)[`${root}/AXL-1`], "trusted");
  const downgraded = withUntrusted(base, `${root}/AXL-1`);
  assert.equal(workspaceTrust(downgraded, root)[`${root}/AXL-1`], "untrusted");
  assert.match(downgraded, /\[projects."\/home\/k\/axiom"\]\ntrust_level = "trusted"/);
  assert.match(downgraded, /enabled = true/);
  assert.equal(withUntrusted(downgraded, `${root}/AXL-1`), downgraded, "idempotent");
});

test("unsupported paths and duplicate tables are refused", () => {
  assert.throws(() => withUntrusted(base, "relative/AXL-1"));
  assert.throws(() => withUntrusted(base, `${root}/a"b`));
  assert.throws(() =>
    withUntrusted(
      `${base}\n[projects."${root}/AXL-1"]\ntrust_level = "trusted"\n`,
      `${root}/AXL-1`,
    ),
  );
});

test("a workspace table with any other key is not untrusted", () => {
  const extra = `${base}\n[projects."${root}/AXL-3"]\ntrust_level = "untrusted"\nmodel = "x"\n`;
  assert.equal(workspaceTrust(extra, root)[`${root}/AXL-3`], "<other>");
});

test("the gate fingerprint ignores only untrusted ticket-workspace registrations", () => {
  const roots = [root];
  const before = withUntrusted(base, `${root}/AXL-1`);
  // A new untrusted ticket workspace: no fingerprint change.
  assert.equal(
    fingerprintText(withUntrusted(before, `${root}/AXL-9`), roots),
    fingerprintText(before, roots),
  );
  // A trusted workspace, a non-ticket project, a nested path or any other edit: changes it.
  for (const edit of [
    `${before}\n[projects."${root}/AXL-9"]\ntrust_level = "trusted"\n`,
    `${before}\n[projects."/elsewhere/AXL-9"]\ntrust_level = "untrusted"\n`,
    `${before}\n[projects."${root}/AXL-9/sub"]\ntrust_level = "untrusted"\n`,
    `${before}\n[projects."${root}/AXL-9"]\ntrust_level = "untrusted"\nmodel = "x"\n`,
    before.replace("enabled = true", "enabled = false"),
    `model = "y"\n${before}`,
  ])
    assert.notEqual(fingerprintText(edit, roots), fingerprintText(before, roots), edit.slice(-80));
  // Downgrading a trusted workspace changes the fingerprint (it was in it before).
  assert.notEqual(fingerprintText(before, roots), fingerprintText(base, roots));
});

test("register writes atomically and keeps the file mode", () => {
  const dir = mkdtempSync("/var/tmp/axiom-trust-test-");
  try {
    const file = `${dir}/config.toml`;
    writeFileSync(file, base, { mode: 0o600 });
    assert.equal(register(`${root}/AXL-5`, file), true);
    assert.equal(register(`${root}/AXL-5`, file), false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(workspaceTrust(readFileSync(file, "utf8"), root)[`${root}/AXL-5`], "untrusted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
