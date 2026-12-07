# Issues

Found in the review of 2026-11-17. Check an item off when it is fixed.

## Flow bugs (reported)

- [x] 1. Manual prompt never typed in ("D7ES MR/PR Feedback"): Claude Code's focus report `\x1b[O`, sent when ▶ is clicked, counts as typing, so `fill()` thinks the input has text and never pastes (`src/runController.ts:515`, `src/runController.ts:214`). Fix: strip focus and other terminal reports in `typed()`, also for `pastedTabs`. Test first: "a focus report does not count as typing" in `src/runController.test.ts`. Confirmed.
- [x] 2. Second tab's ▶ ignores the first click when several paused runs are played. Not reproduced. Likely the row is redrawn under the cursor from out-of-order poll replies (`src/runController.ts:474`). Also: A's ▶ clears B's error (`src/main.ts:213`), and ▶ stays disabled after a failed action (`src/flows.ts:302`). Fix: number polls and drop stale replies, re-enable ▶ on failure, per-row errors. Next step: log press, click and redraw in the real app.

## Rust: runs and flows

- [x] 3. `start` skips `flows::check`, so an older misag runs a newer graph version (`src-tauri/src/runs.rs:819`).
- [x] 4. Any prompt starting with `/` is ignored at a Manual prompt step, such as `/review` or a path, so the run gets stuck (`src-tauri/src/runs.rs:971`).
- [x] 5. Moving a run on while Claude is still answering makes the late reply count for the next step (`src-tauri/src/runs/transition.rs:178-192`, `src-tauri/src/runs.rs:916`).
- [x] 6. A NULL `prefill_token` hands out token 0, which can never be acknowledged, so the draft is pasted again and again (`src-tauri/src/runs.rs:950`, `src-tauri/src/runs/transition.rs:198`).
- [x] 7. `flow export` checks that the file exists, then writes it separately, and follows a dangling symlink; use `create_new(true)` (`src-tauri/src/cli.rs:219`).
- [x] 8. Maintainability:
  - The run state is defined in four places that must agree (`from_columns`, `columns`, SQL CHECKs, `OWES_CLOSING`), and the status lists in the pre-checks are hard-coded (`src-tauri/src/runs.rs:391-473`, `:770`, `:891`, `:977`).
  - `active()` builds and destructures 8-tuples, so swapped fields compile silently (`src-tauri/src/runs.rs:1294`).
  - `stop` and `stop_tab` take `&Connection` with `new_unchecked`, so misuse fails at runtime (`src-tauri/src/runs.rs:1158`, `:1203`).
  - `runs.rs` is 3163 lines; move its tests to their own file.

## Rust: sessions and platform

- [x] 9. A background job that keeps the terminal open stops the tab from ending; the reader and writer threads, the master fd and the zombie shell leak (`src-tauri/src/session.rs:416-459`). On Windows, ConPTY probably keeps the tab open after `exit`. Windows and macOS parts not compiled or run here.
- [x] 10. When the webview goes away, `child.kill()` hits only the shell, without the process-group escalation a normal close uses, so jobs can be orphaned (`src-tauri/src/session.rs:444`).
- [x] 11. The Windows clipboard read has no `GlobalSize` bound, so text without a NUL reads past the allocation (`src-tauri/src/win.rs:336`).
- [x] 12. Text typed into a tab whose program has stopped reading queues up without limit (`src-tauri/src/session.rs:391`).
- [x] 13. `resize` accepts 0 columns or rows; `spawn` clamps them (`src-tauri/src/session.rs:469`).
- [x] 14. The resume command is typed before the login shell's startup files finish, so a startup prompt can swallow it (`src-tauri/src/commands.rs:399`). Windows still types at once; dash is never resumed.
- [x] 15. Windows polling takes a full ToolHelp process snapshot for every tab; share one per poll (`src-tauri/src/session.rs:514`, `src-tauri/src/win.rs:170`, `src-tauri/src/commands.rs:511`). Not compiled for Windows here. Follow-up from review: give `Sessions` one foreground API on both platforms, owning the snapshot.

## Rust: hooks and database

- [x] 16. On `/clear`, a failing `clear_tab` returns before `record_claude_session`, so after a restart the tab resumes the cleared conversation; the two writes are also not atomic (`src-tauri/src/claude/hook.rs:35-41`). Done except atomicity: `clear_tab` still opens its own transaction.
- [x] 17. Stop events are dropped silently, with no log entry, when the database schema doesn't match this binary (`src-tauri/src/claude/hook.rs:137`). Review: the logged failure repeats every turn and brings back a dismissed banner; handled with 19.
- [x] 18. Lines from concurrent hooks can interleave in the hook log; write each line with one `write_all` (`src-tauri/src/claude/hook_log.rs:39`).
- [x] 19. The "hook problem" banner clears only after a SessionStart, and the timestamp check compares whole seconds strictly (`src-tauri/src/claude/hook_log.rs:106`).
- [x] 20. The raterm import trusts `claude_pid` values whose process IDs may have been reused (`src-tauri/src/db/raterm_import.rs:100`). Linux only: macOS and Windows still trust a live pid.
- [x] 21. Missing tests: `/clear` when `clear_tab` fails, unhandled hook events, clearing failures logged by Stop or UserPromptSubmit, concurrent `log_failure`.

## Features

- [x] 22. Undo and redo for the flow chart (Ctrl+Z; Ctrl+Shift+Z or Ctrl+Y), frontend only in `src/flowEditor.ts`:
  - Keep `undo` and `redo` stacks of `JSON.stringify(graph)` snapshots, capped at about 100.
  - Before each edit, call `record(group?)`: moving (`:158`), connecting or disconnecting (`:165-174`), adding or removing a step (`:268-299`), editing title or text (`:309-323`), outputs (`:325`), max runs (`:363`), and the clear checkbox (`:355`).
  - Merge typing in one field into a single undo step by its group key.
  - Restore through `changed(true)`, so the normal save writes it.
  - Listen for the keys on the editor element, and skip it when focus is in an input or textarea.
  - Commit any pending field before undoing.
