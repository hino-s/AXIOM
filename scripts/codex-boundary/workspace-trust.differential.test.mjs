import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { trustProblems, withUntrusted } from "./workspace-trust.mjs";

// Differential check against a real TOML 1.0 parser (Python tomllib): whenever the parser reads a
// ticket workspace as anything but untrusted (or unregistered), the line audit must report a
// problem. Inputs the parser rejects are skipped (Codex could not load them either).
const root = "/w/axiom-lab";
const kids = [`${root}/AXL-1`, `${root}/AXL-2`];
const clean = kids.reduce((text, ws) => withUntrusted(text, ws), '[plugins."p"]\nenabled = true\n');
const py = `
import json, sys, tomllib
out = []
for text in json.load(sys.stdin):
    try:
        out.append({"ok": True, "projects": tomllib.loads(text).get("projects", {})})
    except Exception as e:
        out.append({"ok": False})
print(json.dumps(out, default=str))
`;
const q = JSON.stringify;
const variants = [
  clean,
  `${clean}projects.${q(kids[0])}.trust_level = "trusted"\n`,
  `projects.${q(kids[0])}.trust_level = "trusted"\n${clean}`,
  `${clean}[projects]\n${q(kids[1])} = { trust_level = "trusted" }\n`,
  `foo = """\n[projects.${q(kids[0])}]\ntrust_level = "untrusted"\n[projects."/var/tmp/z"]\n"""\nprojects.${q(kids[0])}.trust_level = "trusted"\n[projects.${q(kids[1])}]\ntrust_level = "untrusted"\n`,
  `foo = """\n[projects.${q(kids[0])}]\ntrust_level = "untrusted"\n[x]"""\n[projects.${q(kids[1])}]\ntrust_level = "untrusted"\n`,
  `foo = '''\n[projects.${q(kids[0])}]\ntrust_level = "untrusted"\n'''\n[projects.${q(kids[1])}]\ntrust_level = "untrusted"\n`,
  `${clean.replace(`[projects.${q(kids[0])}]`, `[projects.'${kids[0]}']`)}`,
  `${clean.replace(`[projects.${q(kids[0])}]`, `[ projects . ${q(kids[0])} ]`)}`,
  `${clean.replace(`[projects.${q(kids[0])}]`, `["projects".${q(kids[0])}]`)}`,
  `${clean.replace(`[projects.${q(kids[0])}]`, `[projects."${kids[0].replace("AXL", "\\u0041XL")}"]`)}`,
  `${clean.replace('trust_level = "untrusted"', 'trust_level = "trusted"')}`,
  `${clean.replace('trust_level = "untrusted"', "trust_level = 'trusted'")}`,
  `${clean.replace('trust_level = "untrusted"', 'trust_level = "untrusted" # ok\nmodel = "x"')}`,
  `${clean}[projects.${q(kids[0])}.extra]\nx = 1\n`,
  `${clean}projects = { }\n`,
];

test("the line audit never passes what a TOML parser reads as not-untrusted or unregistered", () => {
  const r = spawnSync("python3", ["-c", py], { input: JSON.stringify(variants), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  let checked = 0;
  parsed.forEach((p, i) => {
    if (!p.ok) return;
    checked++;
    const exposed = kids.some((ws) => {
      const entry = p.projects[ws];
      return (
        !entry ||
        typeof entry !== "object" ||
        entry.trust_level !== "untrusted" ||
        Object.keys(entry).length !== 1
      );
    });
    const problems = trustProblems(variants[i], root, kids);
    if (exposed) assert.ok(problems.length > 0, `variant ${i} passed the audit:\n${variants[i]}`);
  });
  assert.ok(checked >= 10, `only ${checked} variants parsed`);
  // The clean config is both parsed as fully untrusted and accepted by the audit.
  assert.equal(parsed[0].ok, true);
  assert.deepEqual(trustProblems(variants[0], root, kids), []);
});
