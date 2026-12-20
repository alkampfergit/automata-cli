# Plan: Feature 195
Change `src/github/runDirective.ts` only: add `effort` to `RunDirective`, an `EFFORT_PATTERN`, and a message branch in
`resolveExecution`; widen `effortSource` to allow `message`; show the message source in `describeExecution`.
`src/commands/doWork.ts` passes the empty directive shape. See `research.md`.
