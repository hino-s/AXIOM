# AXIOM migration and side-by-side operation

AXIOM starts from the recorded Orchestrators Git history. The migration captures the previously uncommitted 06B and 07 work in a dedicated commit before rebranding. Older experiment reports, evidence JSON, and the upstream Symphony tree retain their file contents.

| Existing name                                          | AXIOM name                                    |
| ------------------------------------------------------ | --------------------------------------------- |
| Repository and root package `orchestrators`            | `axiom`                                       |
| Workspace package `orchestrator-config`                | `axiom-config`                                |
| Workspace package `orchestrator-slack-watcher`         | `axiom-watcher`                               |
| Slack app and bot display name `Orchestrators`         | `AXIOM`                                       |
| Default environment file `~/.config/orchestrators.env` | `${XDG_CONFIG_HOME:-$HOME/.config}/axiom.env` |

The runner still starts through `pnpm start:symphonies`, and the Watcher starts through `pnpm start:watcher`. Update filters or imports that name the workspace packages. Supply a different environment file with `AXIOM_ENV_FILE` when needed. Integration variables such as `LINEAR_API_KEY`, Slack variables, and `WATCHER_GITLAB_*` retain their existing contracts.

## Operate beside Orchestrators

- Install AXIOM from its own checkout, with a fresh ignored root `config.ts` and separate Symphony instances. The Watcher uses its own checkout-relative SQLite database. Keep any verifier inbox under its own trusted directory.
- Allocate unused Symphony API ports and use different workspace roots. Set explicit roots if the upstream default is shared between checkouts.
- If you run systemd, give the new services their own names, such as `axiom-runner.service` and `axiom-watcher.service`, and point their working directories and environment files to AXIOM.
- Use dedicated Slack and Linear configuration and narrowly scoped GitLab credentials. Sign in to Codex as the intended worker account. Keep local state, credentials, and deployment configuration outside version control.

The intended private GitLab project is `hino-s/axiom` at `http://192.168.0.24/hino-s/axiom`. Existing GitLab projects and running services are outside the migration scope. See [Setup](../SETUP.md) and the [VM runbook](vm-setup-runbook.md).

## Migration verification

The Linux validation used Node 24.22.1 and pnpm 11.25.0. Frozen install, 342 Watcher tests, 16 experimental gate tests, TypeScript, Oxlint, and Knip passed. Symphony's customize instance was generated and `mix build` produced an executable that printed its usage. The upstream CLI returned a nonzero status for `--help`. The repository-wide format check flagged the historical Experiment 01 report. The changed files pass formatting.

Gitleaks checked the reachable Git history and the migration contents. A separate filename inventory checked for credential stores, key files, SQLite state, and local model files. No credential content was copied from the original local environment.

The target GitLab repository already contained a generated README commit. Its history is retained in the migration branch. An unauthenticated Git read could see its HEAD during the migration. Set the GitLab project's visibility to **Private** and review members before pushing the local history. No remote changes or deployed instances are required for local validation.
