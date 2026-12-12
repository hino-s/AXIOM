<p align="center"><img src="docs/assets/axiom.svg" width="128" alt="AXIOM logo"></p>

# AXIOM

**Autonomous Software Engineering**

**Specify intent. Constrain behavior. Verify with evidence.**

[日本語](README.ja.md)

AXIOM is a goal-driven, behavior-constrained, and evidence-verified autonomous software engineering system.

## What is AXIOM?

AXIOM connects issue-driven coding with independent verification. Symphony assigns each issue a workspace and runs Codex. The Watcher records task events, projects state to Slack and Linear, and reconciles GitLab merge observations against trusted evidence. Policy determines when a verified change is eligible to merge.

## Why AXIOM?

Manual reviews and approvals can queue work for decisions that code can make. An agent's confidence is a poor substitute for a reproducible test. Detailed plans can age quickly when development exposes new facts. AXIOM puts observable contracts, fast feedback, and independent checks into the development loop so the codebase helps enforce its own quality.

## Development philosophy

- **SDD** records goals, requirements, constraints, versions, and acceptance criteria. Prototypes test design hypotheses as the implementation evolves.
- **BDD** expresses observable outcomes as executable contracts, using the test format that fits the behavior.
- **pstack** supports exploration, falsification, and decisions backed by execution evidence.
- **Deterministic engineering** uses codebase structure, types, tests, and operational controls to make correctness easier to enforce.

See [the development principles](docs/philosophy.md) and [repository guidelines](AGENTS.md).

## Sources of truth

Keep one authoritative representation per concern.

| Concern         | Authoritative evidence                                                             |
| --------------- | ---------------------------------------------------------------------------------- |
| Intent          | Task goals, stakeholder requirements, constraints, and success criteria            |
| Behavior        | Executable contracts, acceptance tests, types, schemas, and invariants             |
| Empirical state | Build and test results, verified commits, and observations from GitLab and runtime |

Trace these concerns to one another as the task changes. Existing issue, code, and event stores can carry the links.

## Architecture

Solid lines show existing paths. Dotted lines identify isolated experiments or planned integrations, including Hermes-assisted discovery and OKD delivery.

```mermaid
flowchart LR
    H[Human] --> L[Linear]
    S[Slack] <--> W[AXIOM Watcher]
    L <--> W
    R[AXIOM Runner] --> Y[Symphony]
    L --> Y
    Y --> C[Codex App Server]
    C --> X[Isolated workspace and codebase]
    W --> D[(SQLite task events)]
    X -. isolated experiment .-> V[Independent verifier]
    V -. isolated experiment .-> G[Evidence Gate]
    G -. isolated experiment .-> I[GitLab]
    I --> W
    H -. planned .-> M[Hermes]
    M -. planned .-> L
    P[pstack skills] -. validated in 06B .-> C
    I -. planned delivery .-> O[OKD]
```

See [architecture](docs/architecture.md), [workflow setup](docs/workflows.md), and the [trust model](docs/trust-model.md).

## Development lifecycle

The target lifecycle moves from goal discovery to requirements and behavioral contracts, hypothesis and prototype, implementation, independent verification, autonomous retry, evidence-based merge, runtime verification, and continuous improvement. The implementation status below records which steps have been demonstrated together.

## Core capabilities and status

| Status                   | Scope                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Implemented              | Symphony supervision, per-issue workspaces, Codex App Server, Linear and Slack integration, SQLite task journal                            |
| Experimentally validated | Independent verification, SHA-bound evidence, protected GitLab merge, read-only reconciliation, and authenticated Codex with pstack in 06B |
| Partially integrated     | Generation-bound attempt reservation and Workpad retry in the native path, tested with real SQLite and a Linear test transport in 07       |
| Planned                  | Full authenticated Symphony–Linear–GitLab run, controlled pstack evaluation, Hermes goal discovery, and OKD runtime verification           |

The [experiment index](docs/experiments.md) links reports and machine-readable evidence.

## Trust and security

The implementation workspace and the verifier operate under separate authority. The verifier uses protected policy and pins evidence to a commit and base. A dedicated merge credential stays with the trusted gate. The journal records generations, launch budgets, and observations across restarts. Stale evidence fails the gate. Linear displays and schedules work, while the trusted journal derives the merge outcome. See the [trust model](docs/trust-model.md).

## Getting started

Use a Linux VM with Node.js 24+, pnpm 11+, Elixir 1.19, and Erlang 28. Configure AXIOM's Slack and Linear integrations and create a Symphony instance using the [setup guide](SETUP.md).

```sh
npm run setup
pnpm install --frozen-lockfile
cp config.example.ts config.ts
./scripts/setup-symphony.sh my-instance customize
codex login status
```

Sign in to Codex as the Symphony worker account when required. Configure and build the instance, then run `pnpm start:symphonies` and `pnpm start:watcher` in separate terminals. The standard path uses authenticated Codex. The [VM runbook](docs/vm-setup-runbook.md) and [migration notes](docs/migration.md) cover side-by-side operation.

## Project structure

| Path                                 | Responsibility                                                   |
| ------------------------------------ | ---------------------------------------------------------------- |
| `watcher/`                           | Supervisor, Watcher, integrations, and SQLite migrations         |
| `config/`                            | Typed workspace configuration                                    |
| `symphony_template/` and `overlays/` | Upstream Symphony and AXIOM workflow customization               |
| `scripts/`                           | Instance setup, operational commands, and experimental verifiers |
| `docs/`                              | Architecture, operations, and historical evidence                |

## Roadmap

- Verify the native end-to-end path with authenticated Symphony and isolated live services.
- Expand self-governing codebases with executable specifications and behavior-focused tests.
- Measure pstack and codebase changes under controlled conditions.
- Connect runtime verification and OKD delivery.
- Explore goal-driven Hermes integration and use observed failures to guide continuous improvements.

## References and acknowledgments

AXIOM draws on spec-driven development, behavior-driven development, [pstack](https://github.com/cursor/plugins/tree/main/pstack), and Lauren Tan's [All Code Is Slop (Except Mine)](https://www.youtube.com/watch?v=O_zcc6Xl12g). It builds on [OpenAI Symphony](https://github.com/openai/symphony) and [OpenAI Codex](https://github.com/openai/codex). The upstream Symphony license is preserved in [`symphony_template/LICENSE`](symphony_template/LICENSE).
