import {
  ErrorCode,
  WebAPIRequestError,
  WebClient,
  type WebAPICallResult,
  type WebClientOptions,
} from "@slack/web-api";

/**
 * Options for every Slack Web API client the Watcher builds (the bot client in start-watcher.ts
 * and the Bolt app client in create-app.ts).
 *
 * The library defaults are unbounded: on a 429 the client pauses its whole request queue and
 * sleeps for whatever Retry-After the server sends, with no cap, then counts that as one of up to
 * 10 ordinary retries spread over about 30 minutes; requests have no timeout. Every other call on
 * the client waits behind that pause, including the polling loop and operational alerts.
 * Here a 429 is rejected at once (WebAPIRateLimitedError, carrying retryAfter) so the caller's own
 * retry path decides, each request is aborted after 10 s, and transport failures are retried twice
 * with at most 2 s between attempts: one call takes at most 3 × 10 s + 0.5 s + 1 s.
 *
 * Accepted trade-off: Slack has no idempotency key, so a post that reached Slack but timed out is
 * sent again by these retries (up to 3 copies per call), and callers that re-post what they could
 * not record (ops alerts, task cards) may add more. Duplicates were preferred to lost posts.
 *
 * A fresh object per call: Bolt and the Socket Mode client mutate the options they are given.
 */
export function slackClientOptions(): WebClientOptions {
  return {
    rejectRateLimitedCalls: true,
    timeout: 10_000,
    retryConfig: { retries: 2, factor: 2, minTimeout: 500, maxTimeout: 2_000 },
  };
}

/**
 * After a call fails in transport (timeout or connection error, after its own retries), calls
 * made in the next 20 s are not sent and fail at once with a WebAPIRequestError, so callers treat
 * them as the transient failure they would most likely have been.
 *
 * Why: when Slack hangs, every call costs the full 31.5 s, and one Watcher poll can make many
 * (one per pending ops alert or delivery), so a poll, and with it the Watcher's restart cycle,
 * grew with the backlog. With this, a poll pays the timeout about once. Shorter than the 30 s
 * before a failed poll is retried (watcher-poll.ts), so every retry sends a real request: a single
 * slow call cannot fail three polls in a row by itself. 429s, HTTP and platform errors are fast
 * already and do not start the window.
 */
export const SLACK_TRANSPORT_FAILURE_SKIP_MS = 20_000;

export function skipCallsAfterTransportFailure<A extends unknown[], R>(
  call: (...args: A) => Promise<R>,
  now: () => number = () => performance.now(),
): (...args: A) => Promise<R> {
  let skipUntil = Number.NEGATIVE_INFINITY;
  return async (...args) => {
    if (now() < skipUntil) {
      throw new WebAPIRequestError(
        new Error(
          `Slack request not sent: a request failed in transport less than ${SLACK_TRANSPORT_FAILURE_SKIP_MS / 1000} s ago`,
        ),
      );
    }
    try {
      return await call(...args);
    } catch (error) {
      if ((error as { code?: unknown } | undefined)?.code === ErrorCode.RequestError) {
        skipUntil = now() + SLACK_TRANSPORT_FAILURE_SKIP_MS;
      }
      throw error;
    }
  };
}

// Every Web API method (chat.postMessage, ...) is bound to apiCall in the WebClient constructor,
// so overriding it covers them all.
class BotWebClient extends WebClient {
  readonly #apiCall = skipCallsAfterTransportFailure(
    (method: string, options?: Record<string, unknown>) => super.apiCall(method, options),
  );

  override apiCall(method: string, options?: Record<string, unknown>): Promise<WebAPICallResult> {
    return this.#apiCall(method, options);
  }
}

/** The Watcher's bot client (start-watcher.ts): the bounded options plus the transport skip. */
export function createSlackWebClient(token: string): WebClient {
  return new BotWebClient(token, slackClientOptions());
}
