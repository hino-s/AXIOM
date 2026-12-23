import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { downloadSlackFile } from "./files.ts";

const fileUrl = "https://files.slack.com/files-pri/image.png";
const htmlError =
  "Slack file download returned an HTML page instead of the file. Check that the bot token has the files:read scope.";

describe("downloadSlackFile", () => {
  it("downloads a private Slack file with the bot token", async (context) => {
    context.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(String(url), "https://files.slack.com/files-pri/image.png");
      assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer xoxb-test");
      return new Response(new Uint8Array([1, 2, 3]));
    });

    const data = await downloadSlackFile(
      "https://files.slack.com/files-pri/image.png",
      "xoxb-test",
      { expectedSize: 3 },
    );

    assert.deepEqual(new Uint8Array(data), new Uint8Array([1, 2, 3]));
  });

  for (const contentType of ["TEXT/HTML", "text/html;charset=UTF-8", "Text/Html ; charset=utf-8"]) {
    it(`rejects ${contentType} without retrying even when the size matches`, async (context) => {
      const fetchMock = context.mock.method(globalThis, "fetch", async () => {
        return new Response("<html>", { headers: { "Content-Type": contentType } });
      });

      await assert.rejects(
        downloadSlackFile(fileUrl, "xoxb-test", { expectedSize: 6, retryDelayMs: 0 }),
        new Error(htmlError),
      );
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }

  for (const [body, expectedSize] of [
    ["ab", 3],
    ["abcde", 3],
    [null, 4],
    ["", 1],
    ["a", 0],
  ] as const) {
    it(`rejects ${JSON.stringify(body)} for expectedSize ${expectedSize}`, async (context) => {
      const fetchMock = context.mock.method(globalThis, "fetch", async () => new Response(body));

      await assert.rejects(
        downloadSlackFile(fileUrl, "xoxb-test", { expectedSize, retryDelayMs: 0 }),
        new Error(`Slack file download did not match the expected size of ${expectedSize} bytes.`),
      );
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }

  it("accepts a missing body when expecting zero bytes", async (context) => {
    context.mock.method(globalThis, "fetch", async () => new Response(null));

    const data = await downloadSlackFile(fileUrl, "xoxb-test", { expectedSize: 0 });

    assert.deepEqual(data, new ArrayBuffer(0));
  });

  for (const type of ["application/force-download", "image/png", "video/mp4", "text/plain"]) {
    it(`accepts matching bytes with ${type}`, async (context) => {
      const bytes = new Uint8Array([1, 2, 3]);
      context.mock.method(globalThis, "fetch", async () => {
        return new Response(bytes, { headers: { "Content-Type": type } });
      });

      const data = await downloadSlackFile(fileUrl, "xoxb-test", { expectedSize: 3 });

      assert.deepEqual(data, bytes.buffer);
    });
  }

  it("stops retrying when a 503 is followed by an HTML page", async (context) => {
    const headers = { "Content-Type": "text/html; charset=utf-8" };
    const fetchMock = context.mock.method(globalThis, "fetch", async () => {
      return new Response("<html>Sign in</html>", { headers });
    });
    fetchMock.mock.mockImplementationOnce(async () => new Response(null, { status: 503, headers }));

    await assert.rejects(
      downloadSlackFile(fileUrl, "xoxb-test", { expectedSize: 48213, retryDelayMs: 0 }),
      new Error(htmlError),
    );
    assert.equal(fetchMock.mock.callCount(), 2);
  });

  it("reports the HTTP status for an HTML error response", async (context) => {
    const fetchMock = context.mock.method(globalThis, "fetch", async () => {
      return new Response(null, { status: 404, headers: { "Content-Type": "text/html" } });
    });

    await assert.rejects(
      downloadSlackFile(fileUrl, "xoxb-test", { expectedSize: 3, retryDelayMs: 0 }),
      new Error("Slack file download returned HTTP 404."),
    );
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  it("checks the actual byte count after a network retry", async (context) => {
    const fetchMock = context.mock.method(globalThis, "fetch", async () => {
      return new Response("ab", { headers: { "Content-Length": "3" } });
    });
    fetchMock.mock.mockImplementationOnce(async () => {
      throw new TypeError("Network failure");
    });

    await assert.rejects(
      downloadSlackFile(fileUrl, "xoxb-test", { expectedSize: 3, retryDelayMs: 0 }),
      new Error("Slack file download did not match the expected size of 3 bytes."),
    );
    assert.equal(fetchMock.mock.callCount(), 2);
  });

  it("prioritizes the transfer limit over a size mismatch", async (context) => {
    const fetchMock = context.mock.method(globalThis, "fetch", async () => {
      return new Response(null, { headers: { "Content-Length": String(25 * 1024 * 1024 + 1) } });
    });

    await assert.rejects(
      downloadSlackFile(fileUrl, "xoxb-test", { expectedSize: 3, retryDelayMs: 0 }),
      /25 MiB transfer limit/,
    );
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  it("rejects non-Slack URLs before sending the bot token", async (context) => {
    const fetchMock = context.mock.method(globalThis, "fetch");

    await assert.rejects(
      downloadSlackFile("https://example.com/image.png", "xoxb-test", { expectedSize: 3 }),
      /non-Slack URL/,
    );
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("rejects unsuccessful Slack downloads", async (context) => {
    context.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));

    await assert.rejects(
      downloadSlackFile("https://files.slack.com/files-pri/image.png", "xoxb-test", {
        expectedSize: 3,
      }),
      /HTTP 403/,
    );
  });

  it("retries transient Slack download failures", async (context) => {
    let attempts = 0;
    context.mock.method(globalThis, "fetch", async () => {
      attempts += 1;
      return attempts === 1
        ? new Response(null, { status: 503 })
        : new Response(new Uint8Array([1, 2, 3]));
    });

    const data = await downloadSlackFile(
      "https://files.slack.com/files-pri/image.png",
      "xoxb-test",
      { expectedSize: 3, retryDelayMs: 0 },
    );

    assert.equal(attempts, 2);
    assert.deepEqual(new Uint8Array(data), new Uint8Array([1, 2, 3]));
  });

  it("rejects oversized files before downloading them", async (context) => {
    const fetchMock = context.mock.method(globalThis, "fetch");

    await assert.rejects(
      downloadSlackFile("https://files.slack.com/files-pri/image.png", "xoxb-test", {
        expectedSize: 25 * 1024 * 1024 + 1,
      }),
      /25 MiB transfer limit/,
    );
    assert.equal(fetchMock.mock.callCount(), 0);
  });
});
