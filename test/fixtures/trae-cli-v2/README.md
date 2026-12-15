# Recorded TRAE CLI 2.0 accounting events

Captured on macOS on 2026-12-09 with installed `traecli 0.219.0` and its app server using the CLI session source. The test used isolated TRAE homes and an OpenAI Responses stand-in on loopback. Only accounting records, thread metadata and replay boundaries remain. The working directory is replaced with `/fixture`.

| Check | What the writer recorded |
| --- | --- |
| Fork timestamps | The default paginated writer recorded a child header and its own calls. For a legacy-shaped parent it copied accounting rows with new outer timestamps. |
| Parent header | The legacy-shaped fork copied the parent's `session_meta` after the child header and before replay. Its ID matched the child's `forked_from_id`, including when the parent contained only display usage. A settings event for the child followed replay. |
| Copied native rows | The legacy-shaped fork kept `thread_id`, `turn_id`, `response_id`, and positive `thread_token_usage.total_tokens` on both copied calls. The paginated fork emitted only its own native row. |
| Subagent | The observed subagent recorded its own usage under its own `thread_id`. Its `session_id` identified the root and `source.subagent.thread_spawn.parent_thread_id` identified the parent. Its rollout contained no copied parent accounting rows. |
| Resume | Restarting the app server and resuming the paginated session appended to the original file. Resuming a legacy-shaped seed converted it to paginated in place, retaining the earlier usage timestamps and a single rollout for the session ID. |
| Legacy cache | The isolated scenarios produced no `traces.jsonl` in the scratch cache. The sandbox protected the default cache. Separately, the existing default 1.x trace files on the test machine predated its first observed 2.0 accounting record. |

- `lifecycle/` captures six calls across restart and resume, a paginated fork, and a delegated subagent call. The model stand-in supplied 2,310 tokens including cache reads.
- `ui-only-fork/` captures an actual fork of a legacy-shaped seed derived from the first two calls, with only `token_count` accounting in the parent. It includes one additional call in the fork and accounts for 1,100 tokens including cache reads.
- `native-fork/` captures an actual fork of the same two-call legacy-shaped seed with its native rows intact. Both calls fall inside their original task's half-hour and account for 330 tokens including cache reads.

The legacy-shaped seeds shift the recorded history back one day and remove the paginated history metadata. The UI-only seed also omits native accounting rows. Both fork outputs come from the installed 0.219.0 writer. The tests compare every bucket before and after removing the parent.

The writer keeps the original display sampling second in `context.contextUsage.sampledAt` when it copies a display event. Copied task start and completion values can also establish the original bucket if they enclose a single half-hour. The parser warns and withholds orphan copies whose original bucket cannot be established. Uploading them at fork time can leave both buckets on a server that retains historical buckets.
