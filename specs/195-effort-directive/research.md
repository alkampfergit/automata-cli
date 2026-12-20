# Research: Feature 195
## Autonomous Decisions
- Decision: the message effort is applied after the executor is resolved and is not dropped on a `tool:` switch.
  Rationale: the author named the level for the run they asked for. Alternatives considered: drop it on a switch
  (rejected: contradicts the issue proposal).
- Decision: no validation of the level. Rationale: same as `--effort`. Alternatives considered: a fixed list
  (rejected: levels differ by executor and model).
