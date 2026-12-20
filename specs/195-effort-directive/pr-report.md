# PR Report: `effort:` message directive

**Branch**: `feature/195-effort-directive`
**Date**: 2026-12-20
**Spec**: specs/195-effort-directive/spec.md

## Summary

A message can now carry `effort:<level>`, like `model:`, to set the reasoning effort of the turn it triggers. Closes #195.

## What's New

- **`effort:` directive**: same matching rules as `model:`; wins over `--effort` and `doWork.effort.<executor>`; `effortSource` is `message`.
- **Docs**: `docs/do-work.md` and `CHANGELOG.md`.

## Testing

- **Unit**: `runDirective.test.ts` covers parsing, precedence, a `tool:` switch and blank values.
