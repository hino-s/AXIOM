import { WebClient, type WebClientOptions } from "@slack/web-api";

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

export function createSlackWebClient(token: string): WebClient {
  return new WebClient(token, slackClientOptions());
}
