# AXIOM trust model

The implementation worker edits its own issue workspace and submits a candidate. The verifier runs protected tests with restricted access to dependencies, secrets, the network, and host files. Candidate code must have no write access to the verifier, evidence inbox or Watcher database. The trusted merge process holds its own GitLab credential. The Watcher uses a separate read-only GitLab token.

Verification evidence binds the project, merge request, candidate SHA, base SHA, and policy. Managed work also binds the task generation and attempt. The gate checks the current head and base before merge and rejects stale evidence. The Watcher reconciles the result with GitLab and persists it in SQLite. A lost response leaves the merge outcome unresolved until the observation succeeds or the bounded read budget is exhausted.

The native integration reserves a launch slot before Codex starts. A later launch needs a current failure receipt and a durable retry reservation. Failed verification can use the existing Linear Workpad for reproduction evidence. Retries remain within the task's generation and budget.

Linear state drives scheduling and display. The Watcher derives merge confirmation from its local journal and GitLab observations. Managed tasks suppress completion callbacks based only on a Linear transition. Runtime verification after deployment is a separate planned stage.

[GitLab trust-boundary experiment](gitlab-trust-boundary.md) · [Persistent reconciliation](gitlab-reconciliation.md) · [Native retry integration](native-workflow-integration.md)
