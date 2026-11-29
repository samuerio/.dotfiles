# Trace Persistence — Worked Examples

Each example states a small hypothetical source contract and scenario. The
fenced output follows `SKILL.md`. None describes an actual repository.

## Contents

1. [Append and restore](#1-append-and-restore)
2. [Whole-file replacement and restart](#2-whole-file-replacement-and-restart)
3. [Transaction rollback versus an independent file write](#3-transaction-rollback-versus-an-independent-file-write)
4. [Failed replacement with an unknown effect](#4-failed-replacement-with-an-unknown-effect)
5. [Unknown write result and a labeled illustrative path](#5-unknown-write-result-and-a-labeled-illustrative-path)
6. [Design mode — an unresolved publication order](#6-design-mode--an-unresolved-publication-order)
7. [Logical deletion and a derived index](#7-logical-deletion-and-a-derived-index)

## 1. Append and restore

Contract: `appendEntry` appends one JSONL record to `session.jsonl`;
`loadSession` reads the records in order. The initial file exists and contains
the first record. The append and subsequent read succeed. The user requests a
normal restart after appending; no other writer acts in this scenario.

```text
INPUT:
  entry = { id: "e2", content: "world" }

CONTEXT:
  append and subsequent read succeed

  normal restart after append; no other writer

BEFORE:
  session.jsonl (JSONL)
    {"id":"e1","content":"hello"}

TRACE:

[append]

CALL appendEntry(entry)
  │
  ▼
APPEND session.jsonl ← {"id":"e2","content":"world"}

[restart]

CALL loadSession()
  │
  ▼
READ session.jsonl
  │
  ▼
RESTORE entries = [e1, e2]

AFTER:
  session.jsonl (JSONL)
    {"id":"e1","content":"hello"}
    {"id":"e2","content":"world"}

  runtime:
    entries = [e1, e2]
```

The record identities in the restored list abbreviate the full records already
shown. Restoration does not itself imply an additional write.

## 2. Whole-file replacement and restart

Contract: `save(nextState)` writes `tasks.json.tmp` and then renames it over
`tasks.json`. The supplied storage contract guarantees atomic replacement for
this same-filesystem rename, but the implementation does not sync the file or
directory. Both calls succeed. `load()` reads `tasks.json` on normal restart.
The read succeeds; no other writer acts.

```text
INPUT:
  nextState = {
    tasks: [{ id: "a", status: "complete" }]
  }

CONTEXT:
  write, same-filesystem atomic replacement, and read succeed

  normal restart after save; no other writer

  no file or directory sync; power-loss durability not established

BEFORE:
  tasks.json
    tasks:
      - { id: "a", status: "pending" }

  tasks.json.tmp
    <absent>

TRACE:

[save]

CALL save(nextState)
  │
  ▼
WRITE tasks.json.tmp ← nextState
  │
  ▼
RENAME tasks.json.tmp → tasks.json

[restart]

READ tasks.json → nextState
  │
  ▼
RESTORE state = nextState

AFTER:
  tasks.json
    tasks:
      - { id: "a", status: "complete" }

  tasks.json.tmp
    <absent>

  durability under power loss: <unknown>

  runtime:
    state = nextState
```

`RENAME` describes publication here, not `COMMIT` or power-loss durability.
The state is projected after a successful normal restart, not a system crash.

## 3. Transaction rollback versus an independent file write

Contract: `process(id)` begins a database transaction, sets the job status to
`"complete"`, writes `{ id, status: "complete" }` to `audit.json` outside the
transaction, checks `verify(id)`, and rolls back and returns `false` when
verification is false. The database contract provides logical rollback;
all storage calls succeed. The verifier returns false. No other writer acts.

```text
INPUT:
  id = "a"

CONTEXT:
  verify("a") returns false

  all storage calls succeed; no other writer

  database rollback discards staged logical row changes

BEFORE:
  jobs.db / jobs[id="a"]
    status: "pending"

  audit.json
    <absent>

TRACE:

CALL process(id)
  │
  ▼
BEGIN jobs.db transaction
  │
  ▼
UPDATE jobs.db / jobs[id="a"].status: "pending" → "complete" (staged)
  │
  ▼
WRITE audit.json ← { id: "a", status: "complete" } (outside transaction)
  │
  IF !verify(id)
  │
  ▼
ROLLBACK jobs.db transaction
  │
  ▼
RETURN false

AFTER:
  jobs.db / jobs[id="a"]
    status: "pending"

  audit.json
    id:     "a"
    status: "complete"
```

The audit file survives the logical rollback. Do not infer physical database
journal cleanup or that the audit file survives power loss.

## 4. Failed replacement with an unknown effect

Contract: `save` writes a new temp file and then renames it over `state.json`.
The source does not establish failure atomicity for the storage adapter. The
write succeeds; rename throws; the error propagates without cleanup. No other
writer acts.

```text
INPUT:
  next = { version: 2 }

CONTEXT:
  temp write succeeds; rename throws

  rename failure atomicity not established; no cleanup or other writer

BEFORE:
  state.json
    version: 1

  state.json.tmp
    <absent>

TRACE:

CALL save(next)
  │
  ▼
WRITE state.json.tmp ← next
  │
  ▼
RENAME state.json.tmp → state.json (failed)
  │
  ▼
SIDE EFFECT propagate rename error

AFTER:
  as of: failed RENAME

  state.json
    <unknown>

  state.json.tmp
    <unknown>
```

The temp file was known to exist after `WRITE`, but its final state is not
established after the failed adapter operation. If the adapter contract instead
guaranteed no effect on failure, the old destination and completed temp file
would remain. Do not substitute that other contract here.

## 5. Unknown write result and a labeled illustrative path

Contract: `add(entry)` appends a JSONL entry and then writes a separate index.
The index write is reached only when append succeeds. Neither operation's
result is supplied in the original request. Both files' initial existence and
contents are unknown. No other writer acts during the scenario.

Without assuming anything, stop at the first path-critical unknown:

```text
INPUT:
  entry = { id: "a", text: "note" }

CONTEXT:
  no other writer

BEFORE:
  entries.jsonl
    <unknown>

  index.json
    <unknown>

TRACE:

CALL add(entry)
  │
  ▼
APPEND entries.jsonl ← {"id":"a","text":"note"} (outcome unknown)

# inferred: append outcome determines whether the index write is reached

AFTER:
  as of: attempted APPEND

  entries.jsonl
    <unknown>

  index.json
    <unchanged>
```

The index is unchanged relative to unknown initial contents; it is not known
to be absent or empty. If the goal is to show the successful lifecycle, the
same contract can instead be traced with explicit assumptions (the known index
write in this example replaces its entire contents with `{ id: "a" }`):

```text
INPUT:
  entry = { id: "a", text: "note" }

CONTEXT:
  no other writer

  assumed: append succeeds

  assumed: index write succeeds

BEFORE:
  entries.jsonl
    <unknown>

  index.json
    <unknown>

TRACE:

CALL add(entry)
  │
  ▼
APPEND entries.jsonl ← {"id":"a","text":"note"}
  │
  ▼
WRITE index.json ← { id: "a" }

# inferred: both storage results are assumed to render the successful path;
# append failure prevents this index write; index failure may leave partial state

AFTER:
  entries.jsonl
    prior records: <unknown>
    appended: {"id":"a","text":"note"}

  index.json
    id: "a"
```

## 6. Design mode — an unresolved publication order

Design narrative: persist the entry and update its derived index. The schema
identifies a record by `id`. No ordering or commit boundary is specified, and
the user's question is what remains if the process crashes between the two
writes. The order materially changes the answer; do not import it from
another implementation.

```text
INPUT:
  entry = { id: "a", text: "note" }

  scenario = crash between entry and index writes

CONTEXT:
  mode = design (intended path)

BEFORE:
  entry store / id="a"
    <unknown>

  derived index / id="a"
    <unknown>

TRACE:

UNDECIDED: which write occurs first, and what publication boundary does it have?

AFTER:
  as of: unresolved design boundary, before either write is established

  entry store / id="a"
    <unknown>

  derived index / id="a"
    <unknown>
```

## 7. Logical deletion and a derived index

Contract: `invalidate(id)` appends a tombstone event to `memory.jsonl`, then
removes the corresponding row from the derived index. `load()` replays the
log; an invalidation event suppresses the active entry without deleting its
original record. The operations and subsequent normal restart succeed; no
other writer acts.

```text
INPUT:
  id = "a"

CONTEXT:
  append, index deletion, and restart read succeed

  no other writer

BEFORE:
  memory.jsonl (JSONL, authoritative)
    {"type":"entry","id":"a","text":"note"}

  index.db / active[id="a"] (derived)
    { id: "a", text: "note" }

TRACE:

[invalidate]

CALL invalidate(id)
  │
  ▼
APPEND memory.jsonl ← {"type":"invalidate","id":"a"}
  │
  ▼
DELETE index.db / active[id="a"]

[restart]

READ memory.jsonl
  │
  ▼
RESTORE activeEntries = []

AFTER:
  memory.jsonl (JSONL, authoritative)
    {"type":"entry","id":"a","text":"note"}
    {"type":"invalidate","id":"a"}

  index.db / active[id="a"] (derived)
    <absent>

  runtime:
    activeEntries = []
```

Invalidating an entry is not physical deletion of its log record. The trace
shows why the entry is absent from runtime state while its original content
still remains in persistent storage.
