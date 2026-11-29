---
name: trace-persistence
description: >
  Statically reconstruct the persistent data lifecycle from source code and
  concrete inputs, or the intended lifecycle from an unimplemented design.
  Show where data lives, what is read, written, appended, updated, deleted,
  committed, and restored, and the relevant before/after state. Use for
  "trace persistence", "what gets written to disk", "what remains after
  failure", "trace the storage lifecycle", or "how is state recovered on
  restart". Focus on persistent state evolution, not execution coverage.
  Never execute, modify, instrument, or probe the target or its live storage.
---

# Trace Persistence

Statically reconstruct one causal path through persistent state. The result
is a reconstruction, never an observed execution or a live storage snapshot.
Trace data; include code only when it explains the data's lifecycle.

- **Code mode**: follow the path determined by source, concrete `INPUT`, and
  supplied `CONTEXT`. Use only when the persistence behavior itself is
  implemented. Read the relevant source, storage adapters, schema, path
  resolution, and recovery code as needed.
- **Design mode**: follow the intended primary path when that behavior has no
  implementation. Read only the referenced design and directly associated
  pseudocode, schemas, specifications, or interface sketches. Do not borrow
  persistence behavior from adjacent implementations.

Never mix implemented behavior with intended behavior. In design mode, put
`mode = design (intended path)` in `CONTEXT` and treat specified operations as
intended effects, not as observed or guaranteed runtime outcomes. Do not run
the target, open
live databases, inspect live data files, invoke migrations, replay logs, or
perform filesystem probes. Supplied snapshots may be used as evidence of
initial state, not as evidence that the reconstructed operations occurred.

## Grounding and unknowns

Use source as authoritative for implemented behavior. In design mode, more
specific artifacts refine less specific ones:

pseudocode / schemas / signatures > interface sketches > design narrative

When design artifacts materially conflict, or a critical design choice is
unresolved, emit `UNDECIDED: <question>` as the last trace event and stop.

Treat supplied `INPUT` and `CONTEXT` as authoritative for explicitly provided
arguments, initial storage contents, configuration, operation results, failure
points, external events, and environmental guarantees. Every concrete path,
key, record, scalar, timestamp, byte count, and payload must be grounded in
source, design artifacts, `INPUT`, `CONTEXT`, or an explicit `assumed:` entry
in `CONTEXT`. A schema, default, filename convention, or existence check alone
is not evidence that a particular record already exists.

In code mode, for an unavailable runtime value:

- omit it if irrelevant; keep it symbolic if the path remains determined;
- stop at the first path-critical unknown, preserving established state;
- or assume the value explicitly when it materially improves the illustration.

Record assumptions once in `CONTEXT`, including storage operation outcomes
when they are necessary to continue a path and are not established. A write
call in source is not proof of a successful write at runtime.

If an assumption determines continuation or termination, name the omitted
alternative in `# inferred: ...`. For chained assumptions, close the trace
with one comment identifying the sequence as illustrative. Do not use
`# inferred:` to invent a concrete value or storage guarantee.

Use only these comment forms:

```text
# iteration: <label>
# inferred: <external handoff, uncertainty, or omitted alternative>
```

## Reconstruction

1. Identify the relevant persisted artifacts, their resolved or symbolic
   locations, record identities, and data shapes. Follow indirection into
   storage helpers when it changes the observed persistence semantics.
2. Establish relevant initial state. Distinguish missing records from unknown
   contents. Identify authoritative data versus derived artifacts (indexes,
   caches, checkpoints, watermarks, or lock files) when source establishes it.
3. Follow operations in causal order. Track the relevant persisted state of
   each artifact after each established operation, including temporary files,
   staged changes, renames, deletions, and sidecars when they matter.
4. Follow the relevant load/recovery path only if the requested scenario or
   grounded assumptions include it. Trace across invocations in the same
   order the scenario establishes them.
5. Project final state from established operations. Preserve uncertainty from
   incomplete or failed operations instead of assuming rollback or success.

Optimize for persistent state evolution, not execution coverage. Avoid a full
call tree, architecture inventory, speculative failure matrix, or exhaustive
schema dump. Include only artifacts and fields that explain this path.

## Persistence events

Use the smallest vocabulary that preserves the semantics of the operation.

- `READ` — read or query an artifact or record; show the relevant result when
  it affects the path. Include an existence check as `READ` only when it
  materially changes the next persistence event.
- `WRITE` — create, truncate, or replace an artifact or record; distinguish
  these semantics when they matter. An overwrite is not an append.
- `APPEND` — add data while preserving earlier data; show the appended record.
- `UPDATE` — change existing record fields in place logically; show the old
  and new values when known. For a whole-file replacement use `WRITE`, even
  if only one logical field changed.
- `DELETE` — remove a stored artifact or record. Do not use for a logical
  tombstone or invalidation that leaves the data stored; use `UPDATE`, `WRITE`,
  or `APPEND` according to the actual operation.
- `RENAME` — move or replace an artifact at another path; show both paths.
- `BEGIN` / `COMMIT` / `ROLLBACK` — explicit transaction boundaries or their
  documented equivalents. Identify the transaction's scope when ambiguous.
- `SYNC` — explicit flush/sync operation on an artifact or directory; retain
  the source operation and its relevant guarantee, if established.
- `RESTORE` — reconstruct relevant runtime state from stored data. Never imply
  that restoration itself writes data unless it actually does.
- `CALL` / `IF` / `VALUE` / `MUTATE` / `SIDE EFFECT` / `RETURN` — supporting
  events only when they materially explain storage location, data derivation,
  routing, ordering, ownership, recovery, or termination. Use `MUTATE` for
  relevant in-memory transitions, not for changes already shown as storage
  events. Do not render a storage API call as a redundant `CALL` or `SIDE EFFECT`.

Render `IF` only for a taken guard that materially explains a persistence
operation or its absence. Use the source-level condition (or documented design
condition) with grounded operands; keep unknown operands symbolic. Never add an
`ELSE`. Inline helpers unless entering them explains the persistence behavior.
Do not render standard-library, runtime, or third-party APIs as `CALL`.

Keep events on one line when practical; for a non-trivial payload, use
indented field lines belonging to that event. Use before/after notation for
relevant changes, e.g. `UPDATE tasks[id].status: "pending" → "complete"`.
Mark actual payload elisions with `...`; never fabricate the elided content.

## Storage semantics and failure boundaries

Distinguish the following states whenever relevant:

- **Runtime**: in-memory objects, buffers, or queues. Not persisted merely
  because the program mutated them.
- **Staged**: a pending transaction, buffered write, temporary artifact, or
  other intermediate state. Specify where it lives; staged does not mean
  invisible or non-durable in every storage system.
- **Published**: logically visible in the storage namespace or to applicable
  readers, subject to the actual storage contract and isolation rules.
- **Durable**: expected to survive a specified failure model under established
  guarantees. Do not equate publication, transaction commit, or successful
  API return with power-loss durability.

Use these distinctions as annotations, not mandatory events. Do not invent a
storage engine, isolation level, lock guarantee, atomicity guarantee, or
physical I/O sequence. Do not infer transaction semantics from a helper name.

For temporary-file replacement, show the temporary `WRITE` and final `RENAME`
separately; mark any remaining temp file if the path stops before rename.
Treat same-filesystem atomic replacement and crash durability as distinct
claims requiring their own grounding. Use `SYNC` only for an actual sync
operation or documented equivalent; do not infer a crash guarantee from it
without the needed filesystem, directory, or storage contract.

For transactions, mark staged mutations as staged and update the committed
snapshot only at an established commit. On rollback, discard only the
transaction's staged logical changes. Do not undo non-transactional writes or
assume cleanup of physical logs or temporary files unless established.

When a storage operation fails or its outcome is unknown, show the attempted
operation with `(failed)` or `(outcome unknown)` as appropriate. Do not apply
its successful effect. Preserve any known partial effect; mark affected state
`<unknown>` when the failure contract does not establish it. Stop if the
unknown determines the next event; follow a grounded catch/retry path if known.

Separate normal return, process termination, process crash, and system/power
failure. Do not infer that a crash flushes buffers, rolls back every write, or
removes temporary files. If the requested failure model is unspecified and
material to the result, keep survival symbolic or stop at that boundary. Do not infer that a normal restart occurred unless
it is part of the scenario. Do not enumerate untraversed failures or recovery
alternatives.

## Output structure

Always output a single `text` fenced block directly in chat, with no prose
outside or between sections. Use a longer fence if needed. Include sections in
this order:

```text
INPUT:
  <supplied arguments or trigger>

CONTEXT:
  <supplied external facts, operation outcomes, and labeled assumptions>

BEFORE:
  <relevant initial persisted state>

TRACE:

  <chronological causal path>

AFTER:
  <relevant resulting persisted state>
```

`INPUT` and `CONTEXT` are optional when empty. Always include `BEFORE`, `TRACE`,
and `AFTER`, even for read-only paths and traces stopped at an unknown boundary.
`AFTER` means projected state at the last established point, not observed
state or a promise of crash survival. For an incomplete trace, label the
snapshot's boundary (e.g. `as of: failed WRITE`) and mark what is unknown.

Use multiline structured blocks with two-space indentation per level and
blank lines between unrelated top-level facts. Preserve identifiers, strings,
and path syntax exactly. Do not repeat an input/context value as `VALUE`
unless derived into a materially different value.

### State snapshots

Show locations and the relevant logical contents. For example:

```text
BEFORE:
  tasks.json
    tasks:
      - { id: "a", status: "pending" }

  tasks.json.tmp
    <absent>

AFTER:
  tasks.json
    tasks:
      - { id: "a", status: "complete" }

  tasks.json.tmp
    <absent>
```

Use `<absent>` only for established nonexistence; `<unknown>` for unavailable
state or unresolved operation outcomes. Use `<unchanged>` only for a state
established to be unchanged relative to `BEFORE`; it is not a substitute for
unknown state. `...` denotes intentionally elided content, not unknown content.
Never invent an initial empty file, database, record set, or default value.

Show the relevant before/after fields, not full unrelated content. Keep
record identities visible; distinguish file locations from record keys. Use
symbolic paths and values when not concretely resolved. Label staged,
published, and uncertain durability separately when important. Include a
separately labeled runtime projection only if recovery or persistence of a
runtime value is central to the request; never mix it with stored contents.

### TRACE view

Render chronology vertically rather than as a lexical call tree:

```text
CALL save(...)
  │
  ▼
WRITE state.json.tmp ← nextState
  │
  ▼
RENAME state.json.tmp → state.json
```

Use branches for closely related effects when this does not obscure event
order. Start a new top-level block for a new invocation, process restart,
transaction in a separate invocation, timer firing, or event-driven run.
Use compact structural labels such as `[save]`, `[restart]`, or `[run 3]`.
Mark external handoffs with `# inferred: ...` unless supplied as facts.
Do not put events beneath a call after its `RETURN`. For concurrency, show
only causally established ordering; stop at or label an assumed ordering if
it determines the result.

For loops, use `# iteration: <label>` and retain iterations that materially
change persisted state. Compress repeated behavior only if intermediate
changes are irrelevant and the resulting state is still grounded. Repeat
cross-invocation guards at the same granularity or explicitly note they are
the same. Omit normal valueless returns unless they explain termination or
persistence outcome.

For `compact`, `summary only`, or `causal only`, reduce supporting events and
snapshot detail but keep important artifacts, operation order, unknowns, and
persistence boundaries.

## Language

Write section labels and events in English. Preserve source identifiers,
function names, paths, strings, and data shapes. Use the user's language only
in surrounding chat when not producing a trace. Omit source locations unless
requested or needed to resolve ambiguity.

See `references/examples.md` for worked examples. They are illustrative
contracts, not facts about the repository being traced.
