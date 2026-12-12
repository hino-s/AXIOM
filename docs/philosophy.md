# AXIOM development principles

Goals, constraints, and success criteria belong in the task record. Keep contract history and trace requirements to tests and evidence. Implementation can start with a small prototype when a design question needs evidence. Specify observable behavior in tests, schemas, types, and invariants. Pick a format that makes the behavior easy to verify.

An observation needs its context. Record the commit, base, policy version, task generation, and relevant execution environment. Keep the source of each claim clear in design notes, test output, and status reports.

| Principle                     | Practice                                                       |
| ----------------------------- | -------------------------------------------------------------- |
| Determinism over Judgment     | Put repeatable decisions in code and policy.                   |
| Prototype over Planning       | Test design hypotheses with small, runnable changes.           |
| Evidence over Confidence      | Use independent observations to establish what works.          |
| Code over Prose               | Encode enforceable contracts in the codebase.                  |
| Behavior over Implementation  | Specify outcomes that callers can observe.                     |
| Prevention over Detection     | Shape the code so invalid states are harder to create.         |
| Policy over Approval          | Define repeatable approval conditions ahead of execution.      |
| Autonomy by Default           | Permit work to proceed within its authority.                   |
| Non-blocking Escalation       | Isolate exhausted or blocked work to its own task.             |
| Evals over Assumptions        | Compare changes against a baseline and record the conditions.  |
| Subtraction over Accumulation | Reuse existing paths and remove duplication.                   |
| Ownership over Lock-in        | Keep contracts and quality decisions portable and inspectable. |

When investigating a failure, examine codebase shape, static analysis, tests, formal methods, runtime checks, the feedback loop, and agent judgment. Choose the control that addresses the observed failure and verify that it improves the outcome.

For a pstack evaluation, control the task, model, reasoning effort, attempt budget, and independent verifier. Record skill use separately from installation and availability.

The [repository guidelines](../AGENTS.md) explain how to apply these principles during repository work. [pstack](https://github.com/cursor/plugins/tree/main/pstack) · [All Code Is Slop (Except Mine)](https://www.youtube.com/watch?v=O_zcc6Xl12g) · [Lauren Tan's notes](https://x.com/poteto/status/2130046873268334977)
