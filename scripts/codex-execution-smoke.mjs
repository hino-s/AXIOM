import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";

const workspace = realpathSync(process.argv[2] ?? ".");
const child = spawn("codex", ["app-server"], {
  cwd: workspace,
  stdio: ["pipe", "pipe", "ignore"],
});
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

// No model turn is needed to check the process, account state, or skill discovery.
const timeout = setTimeout(() => child.kill(), 15_000);
const closed = new Promise((resolve) => child.once("close", resolve));
let spawnFailed = false;
child.once("error", () => (spawnFailed = true));
child.stdin.on("error", () => child.kill());

try {
  async function request(id, method, params) {
    send({ id, method, params });
    for (;;) {
      const { value, done } = await lines.next();
      if (done)
        throw new Error(spawnFailed ? "Codex executable unavailable" : `${method} ended early`);
      const message = JSON.parse(value);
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
  console.log(
    JSON.stringify({
      appServerInitialized: true,
      accountPresent: account.account != null,
      pstackSkillDiscovered,
      modelTurnRequested: false,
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
