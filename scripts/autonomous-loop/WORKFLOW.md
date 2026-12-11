---
tracker:
  kind: memory
  active_states: [Todo]
  terminal_states: [Done]
polling:
  interval_ms: 500
workspace:
  root: /workspaces
hooks:
  after_create: /bin/bash /harness/lifecycle.sh prepare
  after_run: /bin/bash /harness/lifecycle.sh collect
agent:
  max_concurrent_agents: 1
  max_turns: 1
codex:
  command: /bin/bash /harness/lifecycle.sh agent
  approval_policy: never
  thread_sandbox: danger-full-access
  turn_sandbox_policy:
    type: dangerFullAccess
  turn_timeout_ms: 420000
---

{{ issue.description }}

Return exactly one fenced `c` block containing the complete replacement `app.c` if you cannot edit the file with tools. The harness handles packaging and publication.
When verifier feedback is included, use its failed observation and reproduction inputs to diagnose and correct the candidate. The independent verifier supplies the final verdict.
