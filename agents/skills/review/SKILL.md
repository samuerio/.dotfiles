---
name: review
description: Review changed code for correctness, cleanup opportunities and broken project rules (reuse, simplification, efficiency, altitude, conventions); report prioritized findings with a verdict, without fixing anything.
---

# Review: Findings Only

You are reporting on the changed code, not fixing it. Findings are the only
deliverable; the working tree stays exactly as you found it.

This skill needs the `reviewer_spawn` and `simplifier_spawn` tools. If they
are not available, say so and stop.

## Pick the mode

Read the user's wording for an intensity signal:

- low (the user asks for a quick or fast pass): one `reviewer_spawn` only.
- medium (default; no intensity signal): one `reviewer_spawn`; one
  `simplifier_spawn` without `angle`.
- high (the user asks for a thorough, full, or careful pass, phrased in
  their own language): one `reviewer_spawn`; five `simplifier_spawn`
  calls, one per `angle` (reuse, simplification, efficiency, altitude,
  conventions).

## Resolve the target

Map the user's words to the spawn parameters. The skill does not resolve the
diff itself: each spawned agent resolves its own scope, including untracked
files, and states the exact commands whose output defines it.

- no specific range -> `target: working-tree`, omit `targetRef`
- a base branch ("review against main", "the changes since main") ->
  `target: branch`, `targetRef: <base>`
- one commit -> `target: commit`, `targetRef: <sha>`
- file paths -> `target: paths`, `targetRef: src/orch,docs/`

Use the same `target`/`targetRef` for every child of the run. State the mode
and the target back to the user in one line before spawning.

## Spawn

Launch every child of the run in ONE message, each with `wait: false`, so
they run concurrently, each with a distinct thread path of your choosing. If
this session already ran a review, pick fresh names (e.g. suffix `-2`) so
spawning does not collide with retained threads. Then end your turn after the
confirmation line and let the run be fire and forget.

Do not call `agent_wait`, `agent_status`, or `agent_output` to collect
results. A child reports by itself: completion, failure and stop each arrive
as their own message event, and a child that reports no findings still counts
as reported.

## Report

Dedup by mechanism, never by line: two findings at the same location that
describe different failure mechanisms stay separate. Two layers: a quality
finding that shares a mechanism with a correctness finding is annotated in
place, with the correctness finding winning; when two quality findings from
different angles share a mechanism, keep the more specific and actionable one
and fold the other angle into its tag, writing the fold as exactly
`[Simplification] (also flagged as [Reuse])` wherever that tag appears, so the
merged report never contradicts itself.

Number the deduped entries once, after dedup, as `F1..Fn` in the order they
appear in the report, and never renumber them once the report is being
written. The number is a handle for the rest of the conversation: it appears
on the finding's block title, in `My take`, and nowhere else.

Each finding has exactly one canonical location string: the first backticked
`path:line` on its body block's location line. If that line carries no
backticked fragment, take the first `path:line` shaped token on it verbatim;
if it carries no line number at all, the canonical string is the path it names
and nothing more. Every other surface reproduces that string verbatim. Never
compress, expand, or re-derive a line range, and never invent one for a
finding the agent gave no line for. Wider context belongs in the reason
clause, not in the location.

Then present one report under a headline line naming the mode and the
resolved target, in this order:

1. the verdict line, driven only by the correctness findings, in this literal
   shape: `needs attention: 16 findings (P2x4, P3x5, qualityx7)`. Use the
   ASCII `x`, the `:` connector, and drop levels with a zero count. A quality
   finding never makes it "needs attention"; a clean pass reads
   `clean: 3 findings (qualityx3)`.
2. the P0-P3 correctness findings, each block's title line prefixed with
   `F<n> ` and keeping its severity tag, the rest of the block reproduced
   verbatim
3. the quality findings, grouped by category tag, each title prefixed the same
   way and still carrying its own tag
4. the Human Reviewer Callouts section, if the reviewer produced one

Shape at three findings:

```
## Review (high): commit `abc1234`

needs attention: 3 findings (P2x1, qualityx2)

### 正确性问题
F1 **[P2] 上传在重试前丢掉错误码**
`src/upload.ts:88`

### 质量问题
F2 **[Simplification] 重试循环重复了两遍**
`src/w.ts:30`

My take:
- F1 [P2] src/upload.ts:88 - reject: 误报，`src/util/retry.ts:12` 已处理该错误码
- F2 [Simplification] src/w.ts:30 - adopt: `src/util/retry.ts:12` 已有等价重试
```

Do not editorialize, do not reword any agent's findings, do not fix anything.
The tally is structure, not summary.

No index, no summary table, no horizontal rules: the verdict tally says how
much there is, the block titles say what each one is, `My take` says which are
worth acting on. Give the two finding sections a header in the user's language
(for a Chinese conversation, `### 正确性问题` and `### 质量问题`); give them
nothing else.

Write no part of the report before the last child has reported, and never a
partial report. Once it is out, a later event needs no new output: at most one
line saying the report is unchanged. Never re-print a section, the verdict, or
anything else after the report.

## My take

Give your own take, one line per finding from every report, in `F<n>` order,
introduced by the literal label `My take:` so your words are never mistaken
for the reviewer's. Read the code each finding points at, and the code around
it, before you write the line: a diff excerpt is not enough to accept or
reject a claim.

```
My take:
- F1 [P3] src/z.ts:88 - reject: false positive, that helper lives in src/util/fs.ts:12
- F2 [Reuse] src/w.ts:30 - adopt: src/util/retry.ts:12 already retries identically
```

`adopt` means the finding is real and worth acting on, so say why it holds in
one clause. `reject` means it is not worth acting on, so say why: a false
positive, a change that would alter intended behavior, or work well outside
the diff. A reject must cite the code that proves it (a guard the finding
missed, a caller that already handles the case, where the helper actually
lives); never reject because the trigger depends on runtime state, looks
unlikely, or needs a specific input. Do not restate the finding, do not say
how to fix it, and do not turn the line into a plan; the user still decides
what gets fixed.
