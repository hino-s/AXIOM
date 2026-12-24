import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { downloadSlackFile, SlackFileHttpError } from "./files.ts";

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

describe("downloadSlackFile Retry-After", () => {
  const now = Date.parse("2026-12-24T00:00:00.000Z");
  const bytes = new Uint8Array([1, 2, 3]);

  function failure(status: number, retryAfter?: string) {
    const headers = retryAfter === undefined ? undefined : { "Retry-After": retryAfter };
    return new Response(null, { status, headers });
  }

  function nextTurn() {
    return new Promise<void>((resolve) => setImmediate(resolve));
  }

  async function expectHttpError(download: Promise<ArrayBuffer>, status: number) {
    await assert.rejects(Promise.race([download, nextTurn()]), (error) => {
      assert.ok(error instanceof SlackFileHttpError);
      assert.equal(error.status, status);
      assert.equal(error.message, `Slack file download returned HTTP ${status}.`);
      return true;
    });
  }

  for (const [status, retryAfter, retryDelayMs, expectedMs] of [
    [429, "10", 0, 10_000],
    [429, " 007 ", 0, 7_000],
    [429, "0", 60_000, 0],
    [503, "Thu, 24 Dec 2026 00:00:05 GMT", 60_000, 5_000],
    [503, "Thu, 24 Dec 2026 00:00:10 GMT", 0, 10_000],
    [429, "Wed, 23 Dec 2026 23:59:00 GMT", 60_000, 0],
    [429, "Thu, 24 Dec 2026 00:00:00 GMT", 60_000, 0],
    [503, undefined, undefined, 1_000],
    [503, undefined, 2_000, 2_000],
    [503, undefined, 60_000, 60_000],
    [429, "soon", 60_000, 60_000],
    [429, "1.5", 2_000, 2_000],
    [429, "-1", 2_000, 2_000],
    [429, "+5", 2_000, 2_000],
    [429, "1e1", 2_000, 2_000],
    [429, "0x10", 2_000, 2_000],
    [429, "", 2_000, 2_000],
    [429, "2026-12-24T00:00:05Z", 2_000, 2_000],
    [429, "Thu, 24 Dec 2026 99:00:05 GMT", 2_000, 2_000],
  ] as const) {
    const header = JSON.stringify(retryAfter);
    it(`waits ${expectedMs} ms for HTTP ${status} with Retry-After ${header}`, async (context) => {
      context.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
      const fetchMock = context.mock.method(globalThis, "fetch", async () => new Response(bytes));
      fetchMock.mock.mockImplementationOnce(async () => failure(status, retryAfter));

      const download = downloadSlackFile(fileUrl, "xoxb-test", { expectedSize: 3, retryDelayMs });
      await nextTurn();
      if (expectedMs > 0) {
        context.mock.timers.tick(expectedMs - 1);
        await nextTurn();
        assert.equal(fetchMock.mock.callCount(), 1);
        context.mock.timers.tick(1);
        await nextTurn();
      }
      assert.equal(fetchMock.mock.callCount(), 2);
      assert.deepEqual(await download, bytes.buffer);
    });
  }

  for (const [status, retryAfter, label = retryAfter] of [
    [429, "11"],
    [503, "3600"],
    [503, "99999999"],
    [503, "9".repeat(400), "400 digits"],
    [503, "Thu, 24 Dec 2026 00:00:11 GMT"],
  ] as const) {
    it(`fails immediately for HTTP ${status} with Retry-After ${label}`, async (context) => {
      context.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
      const fetchMock = context.mock.method(globalThis, "fetch", async () => new Response(bytes));
      fetchMock.mock.mockImplementationOnce(async () => failure(status, retryAfter));

      const download = downloadSlackFile(fileUrl, "xoxb-test", {
        expectedSize: 3,
        retryDelayMs: 0,
      });
      await expectHttpError(download, status);
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }

  it("reports HTTP 408 when the second attempt asks for 60 seconds", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
    const fetchMock = context.mock.method(globalThis, "fetch", async () => new Response(bytes));
    fetchMock.mock.mockImplementationOnce(async () => failure(500, "1"));
    fetchMock.mock.mockImplementationOnce(async () => failure(408, "60"), 1);

    const download = downloadSlackFile(fileUrl, "xoxb-test", {
      expectedSize: 3,
      retryDelayMs: 0,
      maxAttempts: 3,
    });
    await nextTurn();
    context.mock.timers.tick(999);
    await nextTurn();
    assert.equal(fetchMock.mock.callCount(), 1);
    context.mock.timers.tick(1);
    await expectHttpError(download, 408);
    assert.equal(fetchMock.mock.callCount(), 2);
  });

  it("measures a retry date after an uncapped network retry delay", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
    const fetchMock = context.mock.method(globalThis, "fetch", async () => {
      return failure(503, "Thu, 24 Dec 2026 00:00:21 GMT");
    });
    fetchMock.mock.mockImplementationOnce(async () => {
      throw new TypeError("Network failure");
    });

    const download = downloadSlackFile(fileUrl, "xoxb-test", {
      expectedSize: 3,
      retryDelayMs: 11_000,
    });
    await nextTurn();
    context.mock.timers.tick(10_999);
    await nextTurn();
    assert.equal(fetchMock.mock.callCount(), 1);
    context.mock.timers.tick(1);
    await nextTurn();
    assert.equal(fetchMock.mock.callCount(), 2);
    context.mock.timers.tick(9_999);
    await nextTurn();
    assert.equal(fetchMock.mock.callCount(), 2);
    context.mock.timers.tick(1);
    await expectHttpError(download, 503);
    assert.equal(fetchMock.mock.callCount(), 3);
  });
});
