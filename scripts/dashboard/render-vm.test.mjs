import assert from "node:assert/strict";
import { test } from "node:test";

import { confirmedHeadsOf, maxPageBytes, runnerSource, validatePage } from "./render-vm.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const row = (task_id, body) => ({ task_id, body: JSON.stringify(body) });

test("confirmed heads of one service, newest first, unconfirmed and other services ignored", () => {
  const rows = [
    row("axiom-lab:AXL-1", { state: "confirmed", mergedHead: A }),
    row("axiom-self:AXL-2", { state: "confirmed", mergedHead: C }),
    row("axiom-lab:AXL-3", { state: "unconfirmed", mergedHead: C }),
    row("axiom-lab:AXL-4", { state: "confirmed", mergedHead: B }),
    row("axiom-lab:AXL-4", { state: "confirmed", mergedHead: B }),
    row("axiom-lab:AXL-5", { state: "confirmed", mergedHead: "short" }),
    { task_id: "axiom-lab:AXL-6", body: "not json" },
  ];
  assert.deepEqual(confirmedHeadsOf(rows, "axiom-lab"), [B, A]);
  assert.deepEqual(confirmedHeadsOf(rows, "axiom-self"), [C]);
  assert.deepEqual(confirmedHeadsOf(rows, "axiom"), []);
});

test("only a bounded HTML document that cannot run, load or navigate is accepted", () => {
  assert.equal(validatePage("<!doctype html><html><body>ok</body></html>"), null);
  assert.equal(validatePage("\n  <!DOCTYPE html><p>ok"), null);
  assert.equal(
    validatePage(
      '<!doctype html><a href="#tasks">t</a><a href=#x>x</a><style>p{color:red}</style>',
    ),
    null,
  );
  assert.equal(validatePage(""), "empty output");
  assert.equal(validatePage(undefined), "empty output");
  assert.equal(validatePage("<html>no doctype</html>"), "not an HTML document");
  assert.equal(
    validatePage("<!doctype html><SCRIPT>alert(1)</SCRIPT>"),
    "page contains a script element",
  );
  assert.equal(
    validatePage("<!doctype html><script src=x></script>"),
    "page contains a script element",
  );
  assert.equal(validatePage(`<!doctype html>${"x".repeat(maxPageBytes)}`), "page too large");
  // CSP does not govern top-level navigation, so anything that navigates or loads is refused.
  for (const [html, element] of [
    ['<meta http-equiv="refresh" content="0;url=https://evil.example/?d=AXL-1">', "meta"],
    ["< META http-equiv=refresh content=0>", "meta"],
    ['<link rel="dns-prefetch" href="//evil.example">', "link"],
    ['<base href="https://evil.example/">', "base"],
    ['<iframe src="http://192.168.0.1/"></iframe>', "iframe"],
    ['<object data="x"></object>', "object"],
    ['<embed src="x">', "embed"],
    ['<form action="http://evil.example"><button>go</button></form>', "form"],
    ['<svg><a href="https://evil.example"><text>x</text></a></svg>', "svg"],
    ["<portal src=x></portal>", "portal"],
  ]) {
    assert.equal(
      validatePage(`<!doctype html>${html}`),
      `page contains a ${element} element`,
      html,
    );
  }
  for (const [html, attribute] of [
    ['<a href="https://evil.example/?d=x">x</a>', "href"],
    ["<a href='//evil.example'>x</a>", "href"],
    ["<a href=http://192.168.0.1/admin>x</a>", "href"],
    ['<a/href="javascript:alert(1)">x</a>', "href"],
    ['<a title="t"href="/x">x</a>', "href"],
    ['<a href="&#104;ttps://evil.example">x</a>', "href"],
    ['<img src="data:image/png;base64,AA">', "src"],
    ['<a ping="https://evil.example" href="#x">x</a>', "ping"],
    ['<button formaction="https://evil.example">x</button>', "formaction"],
    ['<td background="https://evil.example/x.png">', "background"],
    // Review bypasses: a quoted "value" starting in text or another attribute hid the real href.
    ["<p>'href='#</p><a href=\"https://evil.example/?d=AXL-1\">x</a><p>'</p>", "href"],
    [
      '<a title="\'href=\'#" href="https://evil.example/" class="\'" style="position:fixed;inset:0">x</a>',
      "href",
    ],
    ['<a href="\uFEFF#x">x</a>', "href"],
    ["<a\fhref\f=\fhttps://evil.example>x</a>", "href"],
  ]) {
    assert.equal(
      validatePage(`<!doctype html>${html}`),
      `page contains a ${attribute} that leaves the page`,
      html,
    );
  }
});

test("the trusted runner only parses the snapshot and renders the page", () => {
  assert.match(runnerSource, /parseSnapshotV2\(JSON\.parse\(readFileSync\("\.\/snapshot\.json"/);
  assert.match(runnerSource, /from "\.\/dashboard\/v2\/page\.ts"/);
  assert.doesNotMatch(runnerSource, /process\.env|fetch|child_process/);
});

test("srcset, ping and attributionsrc are refused even when their first token is a fragment", () => {
  for (const [html, name] of [
    ['<img srcset="#a 1x, https://evil.example/ 2x">', "srcset"],
    ['<a href="#x" ping="# https://evil.example/">x</a>', "ping"],
    ['<a href="#x" attributionsrc="https://evil.example/">x</a>', "attributionsrc"],
    ['<a href="#x" ATTRIBUTIONSRC\n=x>x</a>', "attributionsrc"],
  ]) {
    assert.equal(validatePage(`<!doctype html>${html}`), `page contains a ${name} attribute`, html);
  }
  for (const text of [
    "<p>pings and srcsets are words</p>",
    "<p>Ping test</p>",
    "<p>add a ping endpoint</p>",
    "<p>srcset &amp; ping/ok</p>",
    "<p>ping>pong</p>",
    "<li>✓ ping returns pong</li>",
  ]) {
    assert.equal(validatePage(`<!doctype html>${text}`), null, text);
  }
});
