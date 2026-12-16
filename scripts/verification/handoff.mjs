// Hand-off check for the trusted `after_run` submit hook. A candidate is published only when the
// agent has handed the ticket to verification; a run that failed, hit max turns, or was cut off by
// a crash leaves its work in the workspace for the next run instead of on the merge request.
// Fails closed: an unobservable ticket state is treated as "not handed off".

const ISSUE_STATE_QUERY =
  "query AxiomHandoff($id: String!) { issue(id: $id) { identifier state { name } } }";

/** Returns the ticket's current state name, or undefined when it cannot be observed. */
export async function fetchIssueState(identifier, { apiKey, request = fetch, attempts = 3 } = {}) {
  if (typeof apiKey !== "string" || apiKey.length === 0) return undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await request("https://api.linear.app/graphql", {
        method: "POST",
        headers: { Authorization: apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ query: ISSUE_STATE_QUERY, variables: { id: identifier } }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        const issue = (await response.json())?.data?.issue;
        if (issue?.identifier !== identifier) return undefined;
        return typeof issue.state?.name === "string" ? issue.state.name : undefined;
      }
    } catch {
      // Retry below.
    }
  }
  return undefined;
}

export function isHandedOff(stateName, verifyStatus) {
  return (
    typeof stateName === "string" &&
    typeof verifyStatus === "string" &&
    verifyStatus.trim().length > 0 &&
    stateName.trim().toLowerCase() === verifyStatus.trim().toLowerCase()
  );
}

/**
 * True when the Watcher journal holds a verification verdict for `head`. Read-only; an unreadable
 * journal counts as "no verdict" so the hook never pushes a second head for an attempt by mistake.
 */
export async function headHasVerdict(watcherDb, head) {
  if (typeof watcherDb !== "string" || !/^[0-9a-f]{40}$/.test(head ?? "")) return false;
  try {
    const { createDatabase } = await import("../../watcher/src/persistence/database.ts");
    const { getGitLabTaskEvents } = await import("../../watcher/src/persistence/gitlab-journal.ts");
    const { gitLabVerificationEvent } =
      await import("../../watcher/src/domain/gitlab-reconciliation.ts");
    const database = createDatabase(watcherDb, { readonly: true });
    try {
      return getGitLabTaskEvents(database.db).some(
        (event) =>
          event.type === gitLabVerificationEvent && JSON.parse(event.body ?? "null")?.head === head,
      );
    } finally {
      database.close();
    }
  } catch {
    return false;
  }
}
