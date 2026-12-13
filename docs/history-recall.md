# History recall and older conversations

The `session_history` tool reads original conversation messages from the existing local SQLite index. It complements saved memory notes. Use it when the user asks what they previously said, answered, or discussed.

## Operations

| Operation | Purpose | Important fields |
|---|---|---|
| `list` | Browse earlier user messages without remembering keywords | `from`, `to`, `project`, `session_id`, `cursor` |
| `search` | Find matching original passages | `query`, `role`, `project`, `cursor` |
| `read` | Read a result and its nearby conversation | `session_id`, `entry_id`, `before`, `after`, `offset` |

```json
{"action":"list","project":"renderer","from":"2026-12-01T00:00:00+01:00","to":"2026-12-08T00:00:00+01:00"}
{"action":"search","project":"renderer","query":"surface history"}
{"action":"read","session_id":"<returned session ID>","entry_id":"<returned entry ID>","before":2,"after":2}
```

The default role is `user`. Use `role:"assistant"` for earlier assistant answers, or `role:"all"` for both. Known worker sessions and explicitly agent/system-authored user messages are excluded by default. `include_workers:true` makes them available for diagnostics.

Search ranks matching terms and exact wording before freshness. Broad terms can still rank a brief reminder ahead of the intended detailed message. Use a more specific query or browse the relevant date/project range, then read the result in context.

The default text output budget is 12,000 characters. A requested limit of 20 is a maximum page size. Source metadata and message text can fill the budget sooner. Continue with `next_cursor`, keeping the search filters unchanged. Read long messages with `next_offset`.

Dates with no time use UTC calendar days. Include an ISO timezone offset for local time. Each machine searches its own local index.

## Compatibility

| Existing data | Upgrade behavior |
|---|---|
| Indexed messages, IDs, timestamps, and roles | Retained without a content migration |
| Saved notes and existing evidence | Retained, with evidence fields still optional |
| Original JSONL files | Read as sources, never rewritten by this upgrade |
| Old `session_search` calls | Existing arguments and both legacy/anchor variants remain available |
| Old messages with no author metadata | Available as `author:"unknown"` |
| Old messages with no parent links | Available with explicitly chronological context |
| Known branch ancestry | Context follows parent links and stops at an ambiguous fork |
| New interactive input | Source metadata records a human input event |
| RPC input | Source remains unknown because RPC also carries automation |

A user role alone does not establish human authorship. New metadata stores input origin and a text hash, rather than a second copy of the message. Derived tables hold source paths, aliases, parent links, and indexing progress.

An empty result means no match in the searched index and filters. It does not prove that the discussion never happened. Inspect the returned coverage information before drawing that conclusion.

## Importing large old files

Existing indexed conversations work immediately. Startup imports missed small files within a 2 MiB per-file and 8 MiB per-pass parsing budget. Large or deferred sources appear in the coverage report. Unchanged legacy files can still require a bounded metadata pass even when their message text is already indexed.

Run:

```text
/memory-index-sessions
```

The command streams source files in 64 KiB chunks and saves byte offsets. Each invocation has a 256 MiB total read budget, with at most 64 MiB from one source. Repeat it to resume pending files. Original files remain available throughout.

One JSON record is capped at 2 MiB during streaming. Oversized or invalid text records are reported as incomplete coverage. Existing index entries remain usable. This is separate from the older 100 KiB stored-message cap. If an old indexed message already lost its middle during ingestion, `read` reports `indexed_text_truncated`; SQLite alone cannot reconstruct those omitted characters.

Reading an old result may import at most 1 MiB of ancestry metadata from its source. Progress persists between reads. Source files can be absent, for example after moving the index to another machine. Indexed text still works, while source and branch context are limited by the available metadata.

## Saved-note and learning fixes

Manual search and automatic recall both respect explicit replacement links. A newer note does not replace an older one merely because it is newer. Replacement links remain scoped to the same project and applicable branch/task.

`memory_search` omits explicitly replaced notes by default. Use `include_superseded:true` to inspect them. Exact reads retain historical access and show replacement information. Manual search keeps historical branch/task notes available and labels their applicability. Automatic recall excludes notes that do not apply to the current branch or task.

An exact whole-entry `memory_replace` can intentionally update every sentence atomically. Partial selectors still protect unrelated facts in the selected entry.

Learning prioritizes explicit decisions and corrections over accumulated tool errors. It retains source IDs and the preceding message when available. Czech decision wording and common spelling variants of “remember” are recognized. Learning remains bounded and does not guarantee that every short answer becomes a durable note.

Known obsolete stock phrases in older custom memory policies are corrected when the prompt is built. Unrelated custom instructions and the stored configuration are retained.

Compaction-state reconciliation is implemented in the companion compaction extension and Pi runtime. Its rule is scope-specific: an answer closes only the question it answers. A current development decision does not answer an unrelated deployment question.

## Validation

Public tests use synthetic fixtures. The historical evaluation uses a separate private, frozen corpus with request-time cutoffs and original message IDs. Retrieval rank, source attribution, and model interpretation are separate outcomes. Do not equate any nonempty result with correct recall.
