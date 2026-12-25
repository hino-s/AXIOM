/**
 * Bounds on the Slack app's Socket Mode lifecycle, and the Watcher's fatal exit.
 *
 * The Socket Mode client is built with the library defaults on purpose (create-app.ts):
 * apps.connections.open has no timeout and up to 100 retries, and disconnect() does not cancel a
 * start() or reconnect already in flight. So during a network black hole app.start() can hang for
 * hours, and after app.stop() the in-flight request keeps the event loop alive: the process lingers
 * with the database closed and no polling, and systemd never restarts it. Hence a deadline on
 * app.start() and app.stop(), and an explicit process.exit(1) once the Watcher has given up.
 */

/**
 * app.start() at start-up: apps.connections.open plus the WebSocket hello normally take a few
 * seconds, and the Socket Mode client retries a failed open after 5 s, 10 s, ... so 30 s allows
 * several attempts. Part of the worst-case restart cycle (watcher-poll.test.ts), which must stay
 * within 300 s so that 5 starts fit the unit's 30-minute StartLimit window.
 */
export const SLACK_APP_START_DEADLINE_MS = 30_000;
/** app.stop() on the way out; after it the process exits whatever is still in flight. */
export const SLACK_APP_STOP_DEADLINE_MS = 5_000;

/** Rejects if `promise` has not settled within `ms`; the timer never keeps the process alive. */
function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Runs `body` with a deadline-bound `startApp`, then always stops the app (bounded) and runs
 * `cleanup` (closing the database), in that order, before settling like `body`.
 */
export async function runSlackAppLifecycle(
  app: { start(): Promise<unknown>; stop(): Promise<unknown> },
  body: (startApp: () => Promise<void>) => Promise<void>,
  cleanup: () => void,
  {
    startDeadlineMs = SLACK_APP_START_DEADLINE_MS,
    stopDeadlineMs = SLACK_APP_STOP_DEADLINE_MS,
    report = (error: unknown) => console.error(error),
  }: {
    startDeadlineMs?: number;
    stopDeadlineMs?: number;
    report?: (error: unknown) => void;
  } = {},
): Promise<void> {
  try {
    await body(async () => {
      await withDeadline(app.start(), startDeadlineMs, "Slack app.start()");
    });
  } finally {
    await withDeadline(app.stop(), stopDeadlineMs, "Slack app.stop()").catch(report);
    cleanup();
  }
}

/**
 * The entrypoint's fatal path: when the Watcher rejects (start-up failed, app.start() timed out,
 * or the polling loop gave up), log and exit with status 1 at once, so Restart=on-failure applies
 * even while a Socket Mode reconnect or another handle is still open. The cleanup already ran in
 * runSlackAppLifecycle. A verification child (gitlab-verification-dispatch.ts) is not waited for:
 * systemd stops the rest of the unit's cgroup, SIGKILLing a verifier container's podman after
 * TimeoutStopSec (10 s with the H2b drop-in; the container's PID 1 ignores SIGTERM), and the
 * verification is dispatched again from the journal on the next start.
 */
export function exitOnFatal(
  run: Promise<unknown>,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  return run.then(
    () => undefined,
    (error: unknown) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : error);
      exit(1);
    },
  );
}
