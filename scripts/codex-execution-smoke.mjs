import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";

const workspace = realpathSync(process.argv[2] ?? ".");
const useModel = process.argv[3] === "--turn";
const child = spawn("codex", ["app-server"], {
  cwd: workspace,
  stdio: ["pipe", "pipe", "ignore"],
});
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

const timeout = setTimeout(() => child.kill(), useModel ? 120_000 : 15_000);
const closed = new Promise((resolve) => child.once("close", resolve));
let spawnFailed = false;
child.once("error", () => (spawnFailed = true));
child.stdin.on("error", () => child.kill());

try {
  async function nextMessage(method) {
    const { value, done } = await lines.next();
    if (done)
      throw new Error(spawnFailed ? "Codex executable unavailable" : `${method} ended early`);
    return JSON.parse(value);
  }

  async function request(id, method, params) {
    send({ id, method, params });
    for (;;) {
      const message = await nextMessage(method);
      if (message.id !== id) continue;
      if (message.error) throw new Error(`${method} failed`);
      return message.result;
    }
  }

  await request(1, "initialize", { clientInfo: { name: "orchestrators-smoke", version: "1" } });
  send({ method: "initialized" });
  const account = await request(2, "account/read", { refreshToken: false });
  const registry = await request(3, "skills/list", { cwds: [workspace] });
  const pstackSkillDiscovered = registry.data.some(({ skills }) =>
    skills.some(
      ({ name, path }) => /(?:^|:)poteto-mode$/.test(name) && /(?:^|[\\/])pstack[\\/]/.test(path),
    ),
  );
  let modelTurn;
  if (useModel) {
    if (account.account == null) throw new Error("An authenticated Codex account is required");
    const { thread, model } = await request(4, "thread/start", {
      cwd: workspace,
      ...(process.argv[4] && { model: process.argv[4] }),
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
    });
    const expected = "CODEX_AUTHENTICATED_TURN_OK";
    const { turn } = await request(5, "turn/start", {
      threadId: thread.id,
      input: [{ type: "text", text: `Reply with exactly ${expected}. Do not use tools.` }],
    });
    let exactReply = false;
    let toolExecuted = false;
    for (;;) {
      const { method, params } = await nextMessage("model turn");
      if (params?.threadId !== thread.id) continue;
      if (method === "item/completed" && params.turnId === turn.id) {
        const item = params.item;
        if (item.type === "agentMessage") exactReply = item.text.trim() === expected;
        if (
          ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall"].includes(item.type)
        ) {
          toolExecuted = true;
        }
      }
      if (method === "turn/completed" && params.turn.id === turn.id) {
        const info = params.turn.error?.codexErrorInfo;
        const errorKind = typeof info === "string" ? info : Object.keys(info ?? {})[0];
        const errorDetails = info?.[errorKind];
        modelTurn = {
          model,
          completed: params.turn.status === "completed",
          exactReply,
          toolExecuted,
          ...(typeof errorKind === "string" && /^[a-zA-Z]+$/.test(errorKind) && { errorKind }),
          ...(Number.isInteger(errorDetails?.httpStatusCode) && {
            httpStatusCode: errorDetails.httpStatusCode,
          }),
        };
        if (!modelTurn.completed || !exactReply || toolExecuted) process.exitCode = 1;
        break;
      }
    }
  }
  console.log(
    JSON.stringify({
      appServerInitialized: true,
      accountPresent: account.account != null,
      ...(useModel && { chatGptAccount: account.account?.type === "chatgpt" }),
      pstackSkillDiscovered,
      modelTurnRequested: useModel,
      ...(modelTurn && { modelTurn }),
    }),
  );
} catch (error) {
  console.error(error instanceof SyntaxError ? "App Server sent invalid JSON" : error.message);
  process.exitCode = 1;
} finally {
  child.stdin.end();
  child.kill();
  await closed;
  clearTimeout(timeout);
}
