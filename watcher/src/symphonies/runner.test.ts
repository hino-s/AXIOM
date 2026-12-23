import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { enabledServiceRuntimes, superviseServices, type ServiceRuntime } from "./runner.ts";
import { resolveSupervisorConfig } from "../config/runtime.ts";

describe("enabledServiceRuntimes", () => {
  it("uses conventions and excludes disabled services", () => {
    const runtimes = enabledServiceRuntimes(
      resolveSupervisorConfig({
        instances: {
          enabled: {
            enabled: true,
            port: 5101,
            linearTeam: "workspace-a-eng",
          },
          disabled: {
            enabled: false,
            port: 5102,
            linearTeam: "workspace-a-eng",
          },
        },
        linearTeams: linearTeams(),
      }),
      "/repo",
    );

    assert.deepEqual(
      runtimes.map(({ name, port, workingDirectory, logsRoot }) => ({
        name,
        port,
        workingDirectory,
        logsRoot,
      })),
      [
        {
          name: "enabled",
          port: 5101,
          workingDirectory: "/repo/symphonies/enabled/elixir",
          logsRoot: "/repo/data/symphony/logs/enabled",
        },
      ],
    );
  });

  it("starts the Symphony executable directly", async () => {
    await withRuntime(async (runtime) => {
      let command: string | undefined;
      let args: readonly string[] | undefined;
      let spawnOptions: { stdio?: unknown } | undefined;
      const child = fakeChild();
      const stop = await superviseServices([runtime], {
        spawnProcess: ((
          spawnCommand: string,
          spawnArgs: readonly string[],
          options: { stdio?: unknown },
        ) => {
          command = spawnCommand;
          args = spawnArgs;
          spawnOptions = options;
          return child;
        }) as never,
      });

      stop();

      assert.equal(command, "./bin/symphony");
      assert.deepEqual(args, [
        "--i-understand-that-this-will-be-running-without-the-usual-guardrails",
        "--logs-root",
        runtime.logsRoot,
        "--port",
        "5101",
        "./WORKFLOW.md",
      ]);
      assert.equal(Array.isArray(spawnOptions?.stdio), true);
      assert.equal(spawnOptions?.stdio?.[1], "ignore");
      assert.equal(typeof spawnOptions?.stdio?.[2], "number");
      assert.equal(child.killed, true);
    });
  });

  it("restarts a service after spawn emits error and close", async () => {
    await withRuntime(async (runtime) => {
      let spawnCount = 0;
      const errors: unknown[] = [];
      const children: FakeChild[] = [];
      const stop = await superviseServices([runtime], {
        restartDelayMs: 0,
        reportError: (_serviceName, error) => errors.push(error),
        spawnProcess: (() => {
          spawnCount += 1;
          const child = fakeChild();
          children.push(child);
          if (spawnCount === 1) {
            queueMicrotask(() => {
              child.emit("error", new Error("spawn failed"));
              child.emit("close", 1);
            });
          }
          return child;
        }) as never,
      });

      // Wait for the restart instead of a fixed 10 ms: under load the restart can take longer.
      await waitUntil(() => spawnCount >= 2, 2_000);
      stop();

      assert.equal(spawnCount, 2);
      assert.equal(errors.length, 1);
      assert.equal(children[1].killed, true);
    });
  });

  it("gives each instance its own service name and GitLab binding, and starts none without one", async () => {
    await withRuntime(async (runtime) => {
      const bindings = await mkdtemp(join(tmpdir(), "symphony-bindings-"));
      const saved = { ...process.env };
      try {
        await writeFile(
          join(bindings, "service-a.env"),
          [
            "AXIOM_GITLAB_PROJECT_ID=2",
            "AXIOM_GITLAB_PROJECT_PATH=root/lab-a",
            "AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE=/s/a-implementer.token",
            "AXIOM_GITLAB_READ_TOKEN_FILE=/s/a-read.token",
            "AXIOM_GITLAB_GATE_TOKEN_FILE=/s/a-merge.token",
          ].join("\n"),
        );
        Object.assign(process.env, {
          AXIOM_SERVICE: "axiom-lab",
          AXIOM_GITLAB_PROJECT_ID: "1",
          AXIOM_GITLAB_SERVICES_DIR: bindings,
        });
        const envs = new Map<string, NodeJS.ProcessEnv>();
        const errors: string[] = [];
        const unbound = { ...runtime, name: "service-b", port: 5102 };
        const stop = await superviseServices([runtime, unbound], {
          restartDelayMs: 60_000,
          reportError: (name, error) => errors.push(`${name}: ${String(error)}`),
          spawnProcess: ((
            _command: string,
            _args: readonly string[],
            options: { env: NodeJS.ProcessEnv },
          ) => {
            envs.set(options.env.AXIOM_SERVICE!, options.env);
            return fakeChild();
          }) as never,
        });
        stop();
        assert.deepEqual([...envs.keys()], ["service-a"]);
        assert.equal(envs.get("service-a")?.AXIOM_GITLAB_PROJECT_ID, "2");
        assert.equal(envs.get("service-a")?.AXIOM_GITLAB_GATE_TOKEN_FILE, "/s/a-merge.token");
        assert.equal(envs.get("service-a")?.LINEAR_API_KEY, "lin_test");
        assert.equal(errors.length, 1);
        assert.match(errors[0]!, /service-b: .*no binding for service service-b/);
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
        await rm(bindings, { recursive: true, force: true });
      }
    });
  });

  it("leaves the lab.env instance's environment unchanged in single-project mode", async () => {
    await withRuntime(async (runtime) => {
      const saved = { ...process.env };
      try {
        delete process.env.AXIOM_GITLAB_SERVICES_DIR;
        Object.assign(process.env, {
          AXIOM_SERVICE: "service-a",
          AXIOM_GITLAB_PROJECT_ID: "1",
          AXIOM_GITLAB_PROJECT_PATH: "root/lab",
        });
        let env: NodeJS.ProcessEnv | undefined;
        const stop = await superviseServices([runtime], {
          spawnProcess: ((
            _c: string,
            _a: readonly string[],
            options: { env: NodeJS.ProcessEnv },
          ) => {
            env = options.env;
            return fakeChild();
          }) as never,
        });
        stop();
        assert.deepEqual(env, { ...process.env, LINEAR_API_KEY: "lin_test" });
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
      }
    });
  });

  it("cancels a pending restart when the supervisor stops", async () => {
    await withRuntime(async (runtime) => {
      let spawnCount = 0;
      const stop = await superviseServices([runtime], {
        restartDelayMs: 20,
        reportError: () => {},
        spawnProcess: (() => {
          spawnCount += 1;
          const child = fakeChild();
          queueMicrotask(() => child.emit("close", 1));
          return child;
        }) as never,
      });

      await wait(0);
      stop();
      await wait(30);

      assert.equal(spawnCount, 1);
    });
  });

  it("rejects duplicate ports before starting services", () => {
    assert.throws(
      () =>
        resolveSupervisorConfig({
          instances: {
            "service-a": {
              port: 5101,
              linearTeam: "workspace-a-eng",
            },
            "service-b": {
              port: 5101,
              linearTeam: "workspace-a-eng",
            },
          },
          linearTeams: linearTeams(),
        }),
      /duplicate ports/,
    );
  });

  it("uses team metadata without loading Watcher workflow statuses", () => {
    assert.deepEqual(
      resolveSupervisorConfig({
        instances: {
          "service-a": {
            port: 5101,
            linearTeam: "workspace-a-eng",
          },
        },
        linearTeams: {
          "workspace-a-eng": {
            apiKey: "lin_test",
            teamId: "team-a",
          },
        },
      }).map(({ name, port }) => ({ name, port })),
      [
        {
          name: "service-a",
          port: 5101,
        },
      ],
    );
  });
});

interface FakeChild extends EventEmitter {
  killed: boolean;
  kill(): boolean;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

async function withRuntime(run: (runtime: ServiceRuntime) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "symphony-supervisor-"));

  try {
    await run({
      name: "service-a",
      port: 5101,
      linearApiKey: "lin_test",
      workingDirectory: directory,
      logsRoot: join(directory, "logs"),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await wait(5);
}

function linearTeams() {
  return {
    "workspace-a-eng": {
      apiKey: "lin_test",
      teamId: "team-a",
      statuses: ["Todo", "In Progress", "Done"],
    },
  };
}
