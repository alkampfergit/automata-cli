# Planning Decisions: `effort:` message directive

**Branch**: `feature/195-effort-directive` | **Date**: 2026-12-20
**Spec**: specs/195-effort-directive/spec.md | **Plan**: specs/195-effort-directive/plan.md | **Research**: specs/195-effort-directive/research.md

## Planning Decisions

- **Message effort survives a `tool:` switch**. Rationale: the author named the level for the run they asked for. Alternative: drop it on a switch.
- **No validation of the level**. Rationale: valid levels depend on executor and model, as for `--effort`. Alternative: a fixed list.
