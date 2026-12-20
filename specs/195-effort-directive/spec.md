# Feature Specification: `effort:` message directive

**Feature Branch**: `feature/195-effort-directive` | **Issue**: #195

## User Scenarios & Testing

### User Story 1 - Pick the effort from a message (P1)
A maintainer writes `effort:high` in a comment to set the reasoning effort for the turn it triggers.

**Acceptance**:
1. Given `effort:max` in the newest message, the executor runs with effort `max` and `effortSource` is `message`.
2. Given `--effort low` and `doWork.effort.claude`, the message value still wins.
3. Given `tool:codex effort:medium`, the executor switches and the message effort is kept.
4. Given an empty value or `effort: high` (space), no directive is read.

## Requirements
- **FR-001** Parse `effort:<level>` with the same rules as `model:` (anywhere, case-insensitive, last wins, not after a
  word character, `-` or `:`).
- **FR-002** Precedence: message, `--effort`, `doWork.effort.<executor>`, none.
- **FR-003** Docs (`docs/do-work.md`) and `CHANGELOG.md`.

## Assumptions
- [AUTO] Value not validated: chose no validation because the valid levels depend on executor and model, as for `--effort`.
- [AUTO] Value is trimmed; a blank value is ignored, like the other effort inputs.
