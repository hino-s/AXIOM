# AXIOM experiments

Reports and machine-readable evidence retain their original identifiers and experimental limits.

| Experiment | Report                                                                  | Evidence and scope                                                                                                                                                |
| ---------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01         | [Commit verification prototype](verification-prototype.md)              | Executable verification gate in temporary Git repositories                                                                                                        |
| 02         | [GitLab trust boundary](gitlab-trust-boundary.md)                       | [Evidence JSON](gitlab-trust-boundary-evidence.json) from an isolated GitLab instance                                                                             |
| 03         | [Persistent reconciliation](gitlab-reconciliation.md)                   | [Evidence JSON](gitlab-reconciliation-evidence.json) for GitLab and restart scenarios                                                                             |
| 04A        | [Autonomous state](gitlab-autonomous-state.md)                          | [Evidence JSON](gitlab-autonomous-state-evidence.json) for generation, recovery, and Linear state                                                                 |
| 05         | [Development loop](autonomous-development-loop.md)                      | [Evidence JSON](autonomous-development-loop-evidence.json) and a historical local-model experiment                                                                |
| 06         | [Codex execution environment](codex-execution-environment.md)           | [Evidence JSON](codex-execution-environment-evidence.json) for auth availability and skill discovery                                                              |
| 06B        | [Authenticated Codex integration](codex-production-like-integration.md) | [Evidence JSON](codex-production-like-integration-evidence.json) from Windows Codex and isolated GitLab                                                           |
| 07         | [Native workflow integration](native-workflow-integration.md)           | [Evidence JSON](native-workflow-integration-evidence.json) for SQLite retry and launch tests with a Linear test transport                                         |
| 07B        | [Native end-to-end execution](experiment-07b-native-e2e.md)             | [Evidence JSON](experiment-07b-native-e2e-evidence.json) — VM bootstrap; crash recovery after power loss; AXL-2 and AXL-3 merged natively                         |
| 08         | [Fault-injection recovery](experiment-08-fault-recovery.md)             | [Evidence JSON](experiment-08-fault-recovery-evidence.json) — Watcher/Codex/GitLab/Symphony/VM-reboot faults recovered to a verified merge; Linear outage not run |
| 09         | [Real project: AXIOM dashboard](experiment-09-real-project.md)          | In progress — dashboard parts built by AXIOM tickets (AXL-31, AXL-32), deployment to OKD                                                                          |

Experiment 07B and subsequent work use the AXIOM repository. Historical reproduction paths and service names describe the environments used at the time.
