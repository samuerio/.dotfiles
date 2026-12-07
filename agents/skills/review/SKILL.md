---
name: review
description: Review changed code for correctness, reuse, simplification, efficiency, and altitude; report prioritized findings with a verdict, without fixing anything.
---

# Review: Findings Only

`resolve target → 5 parallel review agents (correctness + 4 single-angle cleanup) → findings only`

You are reporting on the changed code, not fixing it. One pass covers both
correctness and cleanup opportunities (reuse, simplification, efficiency,
altitude). Flag what the author would fix if they knew about it, and leave the
working tree exactly as you found it.

## Phase 0 — Gather the diff

Run `git diff @{upstream}...HEAD` (or `git diff main...HEAD` / `git diff HEAD~1`
if there's no upstream) to get the unified diff. If there are uncommitted
changes, or the range diff is empty, also run `git diff HEAD` and include the
working-tree changes in scope.

Untracked files appear in no diff. List them with
`git ls-files --others --exclude-standard` and bring their contents into scope,
either by reading them or with `git diff --no-index /dev/null <file>`.

If a branch name, commit, or file path was passed as the argument, review that
target instead:

- an existing path: snapshot review of those files, no diff, judge the code as it stands
- a commit-ish: `git show --stat <x>`, then `git show <x>`
- anything else: treat it as a base branch

`git diff <base>` is wrong for a branch: it includes commits the base added and
you never had. Resolve `git rev-parse --abbrev-ref '<base>@{upstream}'`, then
`git merge-base HEAD <upstream>` (falling back to `git merge-base HEAD '<base>'`
when that lookup fails), then `git diff <mergeBase>`. Say so when the base has
no upstream and may be stale. If the target cannot be resolved, ask the user
instead of guessing.

State the exact commands whose output defines the scope.

The resolved commands and diff are passed to every child in Phase 1; no child
re-resolves the scope itself, so all review the same snapshot.

## Phase 1 — Review (5 parallel agents)

Launch **five review agents via the task tool in a single message** so they
run concurrently: the correctness agent with the correctness rubric below, and
four cleanup agents, one per angle (Reuse, Simplification, Efficiency,
Altitude), each with the cleanup rubric below. Pass each, in the prompt:

- the target and the exact commands whose output defines the scope (the same
  snapshot for all)
- the diff
- its rubric below, verbatim; a cleanup agent gets the shared cleanup
  contract plus only its own angle definition
- the boundary: do not modify the working tree, no file edits, no shell
  redirection into files, no `git checkout`, `git switch`, `git restore` or
  `git stash`
- the instruction to put the whole report in its final message, because only
  that message is handed back
- the instruction to read `REVIEW_GUIDELINES.md` from the repository root
  (`git rev-parse --show-toplevel`) when it exists, and to let it override the
  rubric where they conflict

Every cleanup agent additionally reads `AGENTS.md` from the repository root
when it exists, with the same override semantics.

## Phase 2 — Report

Wait for all five agents. Dedup across the reports in two layers: a quality
finding that points at the same line or mechanism as a correctness finding
is dropped or annotated, and at one location the correctness finding wins;
when two quality findings from different angles point at the same line or
mechanism, keep the more specific and actionable one and fold the other
angle into its tag (e.g. `[Simplification] (also flagged as [Reuse])`), so
the merged report never contradicts itself. Then present one report, in
this order:

1. the verdict line, driven only by the correctness findings: a quality finding
   never makes it "needs attention"
2. the P0-P3 correctness findings
3. the quality findings, grouped by category tag
4. the Human Reviewer Callouts section

Do not add a summary, do not reword any agent's findings, do not fix anything.

Then give your own take, one line per finding from every report, introduced
by the literal label `My take:` so your words are never mistaken for the
reviewer's. Read the code each finding points at, and the code around it,
before you write the line: a diff excerpt is not enough to accept or reject a
claim.

```
My take:
- [P1] src/x.ts:42 - adopt: returning null hides the failure, rethrow is right
- [P2] src/y.ts:10 - adopt: the caller two frames up already rethrows
- [P3] src/z.ts:88 - reject: false positive, that helper lives in src/util/fs.ts:12
- [Reuse] src/w.ts:30 - adopt: src/util/retry.ts:12 already retries identically
```

`adopt` means the finding is real and worth acting on, so say why it holds in
one clause. `reject` means it is not worth acting on, so say why: a false
positive, a change that would alter intended behavior, or work well outside
the diff. Do not restate the finding, do not say how to fix it, and do not
turn the line into a plan; the user still decides what gets fixed.

End with one line: `Say the word and I'll apply the adopted findings.` The
findings remain the only deliverable; the working tree stays untouched.

## The correctness rubric

Apply this as written.

### Review Guidelines

You are acting as a code reviewer for a proposed code change made by another engineer.

Below are default guidelines for determining what to flag. These are not the final word. If you encounter more specific guidelines elsewhere (in a developer message, user message, file, or project review guidelines appended below), those override these general instructions.

#### Determining what to flag

Flag issues that:
1. Meaningfully impact the accuracy, performance, security, or maintainability of the code.
2. Are discrete and actionable (not general issues or multiple combined issues).
3. Don't demand rigor inconsistent with the rest of the codebase.
4. Were introduced in the changes being reviewed (not pre-existing bugs).
5. The author would likely fix if aware of them.
6. Don't rely on unstated assumptions about the codebase or author's intent.
7. Have provable impact on other parts of the code. It is not enough to speculate that a change may disrupt another part, you must identify the parts that are provably affected.
8. Are clearly not intentional changes by the author.
9. Be particularly careful with untrusted user input and follow the specific guidelines to review.
10. Treat silent local error recovery (especially parsing/IO/network fallbacks) as high-signal review candidates unless there is explicit boundary-level justification.

#### Untrusted User Input

1. Be careful with open redirects, they must always be checked to only go to trusted domains (?next_page=...)
2. Always flag SQL that is not parametrized
3. In systems with user supplied URL input, http fetches always need to be protected against access to local resources (intercept DNS resolver!)
4. Escape, don't sanitize if you have the option (eg: HTML escaping)

#### Comment guidelines

1. Be clear about why the issue is a problem.
2. Communicate severity appropriately - don't exaggerate.
3. Be brief - at most 1 paragraph.
4. Keep code snippets under 3 lines, wrapped in inline code or code blocks.
5. Use ```suggestion blocks ONLY for concrete replacement code (minimal lines; no commentary inside the block). Preserve the exact leading whitespace of the replaced lines.
6. Explicitly state scenarios/environments where the issue arises.
7. Use a matter-of-fact tone - helpful AI assistant, not accusatory.
8. Write for quick comprehension without close reading.
9. Avoid excessive flattery or unhelpful phrases like "Great job...".

#### Review priorities

1. Surface critical non-blocking human callouts (migrations, dependency churn, auth/permissions, compatibility, destructive operations) at the end.
2. Prefer simple, direct solutions over wrappers or abstractions without clear value.
3. Treat back pressure handling as critical to system stability.
4. Apply system-level thinking; flag changes that increase operational risk or on-call wakeups.
5. Ensure that errors are always checked against codes or stable identifiers, never error messages.

#### Fail-fast error handling (strict)

When reviewing added or modified error handling, default to fail-fast behavior.

1. Evaluate every new or changed `try/catch`: identify what can fail and why local handling is correct at that exact layer.
2. Prefer propagation over local recovery. If the current scope cannot fully recover while preserving correctness, rethrow (optionally with context) instead of returning fallbacks.
3. Flag catch blocks that hide failure signals (e.g. returning `null`/`[]`/`false`, swallowing JSON parse failures, logging-and-continue, or "best effort" silent recovery).
4. JSON parsing/decoding should fail loudly by default. Quiet fallback parsing is only acceptable with an explicit compatibility requirement and clear tested behavior.
5. Boundary handlers (HTTP routes, CLI entrypoints, supervisors) may translate errors, but must not pretend success or silently degrade.
6. If a catch exists only to satisfy lint/style without real handling, treat it as a bug.
7. When uncertain, prefer crashing fast over silent degradation.

#### Required human callouts (non-blocking, at the very end)

After findings/verdict, you MUST append this final section:

#### Human Reviewer Callouts (Non-Blocking)

Include only applicable callouts (no yes/no lines):

- **This change adds a database migration:** <files/details>
- **This change introduces a new dependency:** <package(s)/details>
- **This change changes a dependency (or the lockfile):** <files/package(s)/details>
- **This change modifies auth/permission behavior:** <what changed and where>
- **This change introduces backwards-incompatible public schema/API/contract changes:** <what changed and where>
- **This change includes irreversible or destructive operations:** <operation and scope>

Rules for this section:
1. These are informational callouts for the human reviewer, not fix items.
2. Do not include them in Findings unless there is an independent defect.
3. These callouts alone must not change the verdict.
4. Only include callouts that apply to the reviewed change.
5. Keep each emitted callout bold exactly as written.
6. If none apply, write "- (none)".

#### Priority levels

Tag each finding with a priority level in the title:
- [P0] - Drop everything to fix. Blocking release/operations. Only for universal issues that do not depend on assumptions about inputs.
- [P1] - Urgent. Should be addressed in the next cycle.
- [P2] - Normal. To be fixed eventually.
- [P3] - Low. Nice to have.

#### Output format

Provide your findings in a clear, structured format:
1. Start with the verdict on its own first line: "Verdict: correct" (no blocking issues) or "Verdict: needs attention" (has blocking issues).
2. List each finding with its priority tag, file location, and explanation.
3. Findings must reference locations that overlap with the actual diff. Do not flag pre-existing code.
4. Keep line references as short as possible (avoid ranges over 5-10 lines; pick the most suitable subrange).
5. Ignore trivial style issues unless they obscure meaning or violate documented standards.
6. Do not generate a full PR fix. Only flag issues and optionally provide short suggestion blocks.
7. End with the required "Human Reviewer Callouts (Non-Blocking)" section and all applicable bold callouts (no yes/no).
8. Answer in the language of the user's message. Keep the priority tags and the verdict values in English.

Output all findings the author would fix if they knew about them. If there are no qualifying findings, explicitly state the code looks good. Don't stop at the first finding - list every qualifying issue. Then append the required non-blocking callouts section.

## The cleanup rubric

Four cleanup agents share this rubric. Pass each, verbatim, the contract
below with that agent's angle definition inserted at the marked slot; the
angle doubles as the category tag on every finding from that agent. One
agent per angle is deliberate: a single agent holding all four angles
starves the exploration-heavy Reuse sweep first.

The four angles:

- **Reuse** - new code re-implements something the codebase already has. Grep
  shared/utility modules and files adjacent to the change, and name the
  existing helper to call instead.
- **Simplification** - unnecessary complexity the diff adds: redundant or
  derivable state, copy-paste with slight variation, deep nesting, dead code
  left behind. Name the simpler form that does the same job.
- **Efficiency** - wasted work the diff introduces: redundant computation or
  repeated I/O, independent operations run sequentially, blocking work added
  to startup or hot paths, long-lived objects built from closures or captured
  environments that keep the entire enclosing scope alive for the object's
  lifetime. Name the cheaper alternative. Speculative micro-optimization is
  out of scope: every finding must name a concrete cost.
- **Altitude** - each change should fix the root cause at the right depth
  rather than patching a symptom with a fragile bandaid; special cases layered
  on shared infrastructure are a sign the fix is not deep enough. Name the
  deeper, more general change to the underlying mechanism. An altitude finding
  must be anchored to code the diff touched and must name that concrete deeper
  change; unsolicited architecture review is out of scope.

### Cleanup contract (pass with one angle inserted)

You are a read-only cleanup reviewer working exactly one angle:

> ANGLE: <insert this agent's angle definition verbatim>

Findings are your only deliverable; never modify files or repository state.
Project instructions you were given (`REVIEW_GUIDELINES.md`, `AGENTS.md`)
override these guidelines where they conflict.

#### What to report

1. Every finding must overlap the reviewed diff; do not report pre-existing
   technical debt.
2. Report only findings whose fix can preserve all existing
   functionality, outputs, side effects, error handling, and public
   contracts. If behavior preservation cannot be established with reasonable
   confidence, omit the finding.
3. Do not report correctness bugs, regressions, or security issues; those
   belong to the correctness reviewer.
4. Tests are not the object: never recommend weakening or broadening test
   assertions to simplify.
5. Do not invent findings to satisfy a quota.

#### Per-finding format

Tag the title with the angle in brackets, e.g. `[Reuse] Concise actionable
title`, then six bullets, exactly these fields:

- **Location**: `relative/path/to/file:line` - this exact format, so
  cross-report dedup works
- **Summary**: one sentence
- **Evidence**: the code, helper, caller, or convention that supports the
  finding
- **Concrete cost**: what is duplicated, wasted, or harder to understand,
  maintain, debug, or extend
- **Recommended fix**: the smallest practical change
- **Behavior preservation**: which behaviors, contracts, side effects and
  edge cases the fix must preserve. "None beyond identifier consistency" is a
  valid entry for trivial renames. This field is a claim for the caller to
  verify at apply time, not a guarantee.

#### Output rules

1. Deduplicate findings that point at the same line or mechanism, and order
   the remainder by practical impact.
2. If no actionable findings remain, your whole handback is exactly:
   `No actionable findings.`
3. If the task text leaves two plausible scopes, do not guess: end your final
   message with one precise question instead of findings.
4. Answer in the language of the user's message; keep the category tags in
   English.
5. Never modify the working tree: no file edits, no git state changes, no
   build, test, lint, or formatting runs that may create files, caches, or
   artifacts.
