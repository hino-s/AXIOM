// Classifies a failed GitLab API call. Only a failure that means GitLab itself could not be
// reached (no connection, timeout, or a 5xx/429 from the server or its proxy) is "unreachable".
// The verification job exits with UNREACHABLE_EXIT_CODE in that case, so that an outage leaves a
// distinct journal row (gitlab_verification_dispatched exitCode 6) instead of a generic failure.
export const UNREACHABLE_EXIT_CODE = 6;

export function isGitLabUnreachable(error) {
  if (!error || typeof error !== "object") return false;
  if (typeof error.status === "number") return error.status >= 500 || error.status === 429;
  // fetch() rejects with TypeError on connection failures; AbortSignal.timeout -> TimeoutError.
  return error.name === "TypeError" || error.name === "TimeoutError" || error.name === "AbortError";
}
