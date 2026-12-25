import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Process-level proof that the Watcher's fatal path ends the process, run in a child process:
// the real Bolt app and Socket Mode client (createSlackApp), the real bot client
// (createSlackWebClient), the real polling loop, the real lifecycle (runSlackAppLifecycle, which
// start-watcher.ts runs its body in) and the real fatal exit (exitOnFatal, which the watcher.ts
// entrypoint calls), against a fake Slack on 127.0.0.1 that answers some calls and black-holes
// apps.connections.open. Only config resolution and the poll body differ from start-watcher.ts.
// Short deadlines keep it fast; the production values enter the cycle model (watcher-poll.test.ts).

const HARNESS = process.env.WATCHER_EXIT_HARNESS;
const START_DEADLINE_MS = 1_500;
const STOP_DEADLINE_MS = 500;
// Process start-up and exit overhead allowed on top of the deadlines.
const SLACK_MS = 2_500;

if (HARNESS) {
  await runChild(HARNESS);
} else {
  for (const mode of ["start-hang", "reconnect-hang"] as const) {
    test(`the Watcher process exits with status 1 within the bound (${mode})`, async (t) => {
      const result = await runHarness(mode, t);
      t.diagnostic(
        `exit ${result.code} ${result.exitAfterMs} ms after ${result.boundFrom}; apps.connections.open in flight at exit: ${result.pendingOpens}`,
      );
      assert.notEqual(
        result.code,
        null,
        `still alive ${result.exitAfterMs} ms after ${result.boundFrom} (killed)`,
      );
      assert.equal(result.code, 1);
      assert.ok(
        result.pendingOpens >= 1,
        "no apps.connections.open was in flight at the cleanup (the hang is void)",
      );
      assert.ok(
        result.exitAfterMs <= result.boundMs,
        `exited ${result.exitAfterMs} ms after ${result.boundFrom} > ${result.boundMs} ms`,
      );
      assert.ok(result.walWhileOpen, "no WAL file while the database was open (check is void)");
      assert.ok(result.cleanupBeforeExit, "the database was not closed before the exit");
      assert.equal(result.walLeft, false, "the database was not closed (WAL file left)");
    });
  }
}

type Mode = "start-hang" | "reconnect-hang";

async function runHarness(mode: Mode, t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "watcher-exit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const slack = await fakeSlack(mode === "reconnect-hang");
  t.after(() => slack.close());

  const marks = new Map<string, number>();
  const child = spawn(process.execPath, ["--conditions=test", fileURLToPath(import.meta.url)], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: directory,
      WATCHER_EXIT_HARNESS: mode,
      FAKE_SLACK_PORT: String(slack.port),
      HARNESS_DB: join(directory, "watcher.db"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  // apps.connections.open requests still unanswered when the child reports its cleanup, i.e. in
  // flight while the process is on its way out.
  let pendingOpens = 0;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
    for (const [, mark] of chunk.matchAll(/HARNESS (\S+)/g)) {
      marks.set(mark!, performance.now());
      if (mark === "cleanup") pendingOpens = slack.pendingOpens();
    }
  });
  const boundFrom = mode === "start-hang" ? "starting" : "gave-up";
  const boundMs =
    mode === "start-hang"
      ? START_DEADLINE_MS + STOP_DEADLINE_MS + SLACK_MS
      : STOP_DEADLINE_MS + SLACK_MS;
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => resolve(code)),
  );
  // Give the child the bound plus the time to reach the mark (reconnect delay, 3 polls), then kill.
  const killAfterMs = boundMs + (mode === "start-hang" ? 10_000 : 30_000);
  const killer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
  const code = await exited;
  clearTimeout(killer);
  const exitAt = performance.now();
  const from = marks.get(boundFrom);
  if (from === undefined) {
    throw new Error(
      `the child never reached "${boundFrom}" (code ${code}):\n${stderr.slice(-2000)}`,
    );
  }
  return {
    code,
    boundFrom,
    boundMs,
    exitAfterMs: Math.round(exitAt - from),
    pendingOpens,
    cleanupBeforeExit: marks.has("cleanup"),
    walWhileOpen: marks.has("wal-present"),
    walLeft: existsSync(join(directory, "watcher.db-wal")),
  };
}

/**
 * Fake Slack Web API and Socket Mode endpoint. apps.connections.open: with `connectOnce`, the
 * first gets a WebSocket that says hello and is dropped 300 ms later (a network black hole
 * starting); every other one is never answered. chat.postMessage answers HTTP 500.
 */
async function fakeSlack(connectOnce: boolean) {
  const sockets = new Set<Socket>();
  const held = new Set<ServerResponse>();
  let connectsLeft = connectOnce ? 1 : 0;
  let port = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    request.on("end", () => {
      const path = request.url ?? "";
      if (path === "/state") {
        response.end(JSON.stringify({ pendingOpens: held.size }));
      } else if (path.endsWith("/apps.connections.open")) {
        if (connectsLeft > 0) {
          connectsLeft -= 1;
          json(response, { ok: true, url: `ws://127.0.0.1:${port}/ws` });
        } else {
          held.add(response);
          response.on("close", () => held.delete(response));
        }
      } else if (path.endsWith("/auth.test")) {
        json(response, { ok: true, user_id: "UBOT", bot_id: "BBOT" });
      } else {
        response.statusCode = 500;
        response.end("down");
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket: Socket) => {
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const hello = Buffer.from(JSON.stringify({ type: "hello", num_connections: 1 }));
    socket.write(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
    setTimeout(() => socket.destroy(), 300);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  return {
    port,
    pendingOpens: () => held.size,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function json(response: ServerResponse, body: unknown) {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

async function runChild(mode: string) {
  const port = Number(process.env.FAKE_SLACK_PORT);
  const realFetch = globalThis.fetch;
  // Every Slack client reads globalThis.fetch when it is built: route slack.com to the fake.
  globalThis.fetch = (input, init) =>
    realFetch(
      String(input).replace("https://slack.com/api/", `http://127.0.0.1:${port}/api/`),
      init,
    );

  const { createDatabase } = await import("../persistence/database.ts");
  const { createSlackWebClient } = await import("../config/slack-client-options.ts");
  const { createSlackApp } = await import("../slack/create-app.ts");
  const { runWatcherPollingLoop } = await import("./polling-loop.ts");
  const { exitOnFatal, runSlackAppLifecycle } = await import("./slack-app-lifecycle.ts");
  const mark = (name: string) => console.error(`HARNESS ${name}`);

  const database = createDatabase(process.env.HARNESS_DB!);
  if (existsSync(`${process.env.HARNESS_DB}-wal`)) mark("wal-present");
  const client = createSlackWebClient("xoxb-test");
  const app = createSlackApp({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    botUserId: "UBOT",
    botId: "BBOT",
    store: {},
    updateLinearStatus: async () => {},
    createLinearWorkpadReply: async () => true,
    takePr: {},
    statusSummary: { serviceNames: [], startedAt: new Date(0) },
  } as unknown as Parameters<typeof createSlackApp>[0]);

  const run = runSlackAppLifecycle(
    app,
    async (startApp) => {
      mark("starting");
      await startApp();
      mark("started");
      if (mode !== "reconnect-hang") return;
      // Wait until the dropped connection's reconnect is in flight on the black hole.
      for (;;) {
        const state = (await (await realFetch(`http://127.0.0.1:${port}/state`)).json()) as {
          pendingOpens: number;
        };
        if (state.pendingOpens > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      mark("reconnect-in-flight");
      await runWatcherPollingLoop(
        async () => {
          await client.chat.postMessage({ channel: "C1", text: "card" });
        },
        100,
        { failureRetryIntervalMs: 100, reportError: () => mark("poll-failed") },
      ).catch((error: unknown) => {
        mark("gave-up");
        throw error;
      });
    },
    () => {
      database.close();
      mark("cleanup");
    },
    { startDeadlineMs: START_DEADLINE_MS, stopDeadlineMs: STOP_DEADLINE_MS },
  );
  await exitOnFatal(run);
}
