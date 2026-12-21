// Observes the real requests an integration cycle makes, so its health reflects actual contact
// with the remote service rather than whether the cycle threw (the GitLab reconciliation and the
// Linear mirror record per-intent/per-task failures internally and resolve normally).
//
// take() returns false if any request in the cycle failed (threw, or was rejected by isFailure),
// true if at least one request succeeded and none failed, and undefined if no request was made
// (nothing was learned, so health is left unchanged).
export function trackContact<A extends unknown[], R>(
  request: (...args: A) => Promise<R>,
  isFailure: (result: R) => boolean = () => false,
) {
  let succeeded = 0;
  let failed = 0;
  return {
    request: async (...args: A): Promise<R> => {
      try {
        const result = await request(...args);
        if (isFailure(result)) failed++;
        else succeeded++;
        return result;
      } catch (error) {
        failed++;
        throw error;
      }
    },
    take(): boolean | undefined {
      const health = failed ? false : succeeded ? true : undefined;
      succeeded = 0;
      failed = 0;
      return health;
    },
  };
}

/** Server-side or throttling failures mean the integration is unavailable; 4xx answers do not. */
export const isUnavailableResponse = (response: unknown) =>
  response instanceof Response && (response.status >= 500 || response.status === 429);
