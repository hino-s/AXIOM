# Symphony workflows

Each generated Symphony instance has its own
`symphonies/<instance-name>/elixir/WORKFLOW.md`. The `symphonies/` directory is
gitignored, so instances can be customized independently without changing the
upstream template.

## Workflow profiles

`scripts/setup-symphony.sh` supports two profiles:

- `customize` (default) — applies this repository's Japanese Linear, pull
  request, review quiet-window, and Docker cleanup conventions
- `official` — copies the upstream Symphony workflow unchanged

Pass a profile explicitly for non-interactive setup:

```sh
./scripts/setup-symphony.sh "<instance-name>" official
./scripts/setup-symphony.sh "<instance-name>" customize
```

The `customize` profile is maintained in
[`../overlays/customize/workflow.patch`](../overlays/customize/workflow.patch),
while `symphony_template/` remains identical to upstream.

The development worker runs Codex App Server using its service-account
authentication and edits the ticket workspace directly. The
[Experiment 05 reproduction harness](autonomous-development-loop.md) stays
under `scripts/autonomous-loop/`. See
[Experiment 06](codex-execution-environment.md) for the authenticated execution
boundary and pstack verification.

The watcher example configuration uses `In Review`, matching the default
`customize` profile. The `official` profile uses Symphony's upstream
`Human Review` status. When using it, set
`watcher.reviewComment.inReviewStatus` to `Human Review`.

## Implementation agent context budget

Every Codex request resends the whole conversation, so the AXIOM instances
(`axiom-lab`, `axiom-self`) should keep the per-request base small. The
instance files are untracked live configuration; the change below is staged in
`~/.config/axiom/staging/codex-tokens/` (`apply.sh`, `rollback.sh`). Once
applied, `codex.command` adds these `--config` overrides after the permission
profile (nothing in `permissions`, `default_permissions`, the sandbox or
`shell_environment_policy` changes):

- `features.multi_agent_v2.max_concurrent_threads_per_session=1`: the root
  agent is the only thread, so `spawn_agent` fails with "agent thread limit
  reached". The model catalog entry of `gpt-6.3-astra` forces multi-agent v2,
  so `features.multi_agent=false` and `features.multi_agent_v2=false` are
  accepted but change nothing (measured with Codex 0.178.0); the collaboration
  tools stay listed.
- `features.apps=false`, `features.plugins=false`,
  `skills.bundled.enabled=false`, `features.goals=false`,
  `features.image_generation=false`: drop the connector namespaces, the plugin
  and system skills list and the unused tools from every request.

The staged prompt tells the agent to work alone without skills, to skip the
operator session start in `AGENTS.md`, and to keep round trips few (batch
commands, use `tail`/`grep` on long output, no re-reads of unchanged files).
The base context is measured with a probe turn ("reply ok") launched like
Symphony (`~/.config/axiom/experiments/10/codex-base-probe.mjs`), and the
per-ticket token use is reported from `~/.codex/sessions` by
`~/.config/axiom/experiments/10/codex-usage.mjs`.

## Per-instance configuration

For the isolated GitLab workflow, see the
[native retry and launch reservation setup](native-workflow-integration.md).

At minimum, configure the Linear project slug, active and terminal states,
workspace, repository, and agent limits:

```yaml
---
tracker:
  kind: linear
  provider:
    project_slug: "<linear-project-slug>"
  required_labels: []
  active_states:
    - Todo
    - In Progress
  terminal_states:
    - Done
    - Canceled
polling:
  interval_ms: 5000
workspace:
  root: ../../../data/symphony/workspaces/<instance-name>
hooks:
  after_create: |
    git clone --depth 1 <repository-url> .
agent:
  max_concurrent_agents: 10
  max_turns: 20
---
```

The `workspace.root` path is relative to the instance's `elixir/` directory.

The watcher also uses `active_states` and `terminal_states` to determine which
tasks remain tracked. See [Tracking model](architecture.md#tracking-model) for
its runtime interpretation and validation behavior.
