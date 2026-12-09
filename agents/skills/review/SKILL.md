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
spawning does not collide with retained threads. End your turn after the
confirmation line: children finish in the background, their completion events
wake you, and you proceed to the Report section once every child of the run
has completed.

## Report

Dedup by mechanism, never by line: two findings at the same location that
describe different failure mechanisms stay separate. Two layers: a quality
finding that shares a mechanism with a correctness finding is annotated in
place, with the correctness finding winning; when two quality findings from
different angles share a mechanism, keep the more specific and actionable one
and fold the other angle into its tag (e.g. `[Simplification] (also flagged as
[Reuse])`), so the merged report never contradicts itself. Then present one
report under a headline line naming the mode and the resolved target, in this
order:

1. the verdict line, driven only by the correctness findings: a quality
   finding never makes it "needs attention"
2. the P0-P3 correctness findings
3. the quality findings, grouped by category tag
4. the Human Reviewer Callouts section, if the reviewer produced one

Do not add a summary, do not reword any agent's findings, do not fix anything.

## My take

Give your own take, one line per finding from every report, introduced by
the literal label `My take:` so your words are never mistaken for the
reviewer's. Read the code each finding points at, and the code around it,
before you write the line: a diff excerpt is not enough to accept or reject
a claim.

```
My take:
- [P3] src/z.ts:88 - reject: false positive, that helper lives in src/util/fs.ts:12
- [Reuse] src/w.ts:30 - adopt: src/util/retry.ts:12 already retries identically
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

End with one line: `Say the word and I'll apply the adopted findings.`
