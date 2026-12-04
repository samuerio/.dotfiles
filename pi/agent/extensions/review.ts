/**
 * Code Review Extension (inspired by Codex's review feature)
 *
 * Provides a `/review` command that prompts the agent to review code changes.
 * Supports multiple review modes:
 * - Review a GitHub pull request (checks out the PR locally)
 * - Review against a base branch (PR style)
 * - Review uncommitted changes
 * - Review a specific commit
 * - Shared custom review instructions (applied to all review modes when configured)
 *
 * Usage:
 * - `/review` - show interactive selector
 * - `/review pr 123` - review PR #123 (checks out locally)
 * - `/review pr https://github.com/owner/repo/pull/123` - review PR from URL
 * - `/review uncommitted` - review uncommitted changes directly
 * - `/review branch main` - review against main branch
 * - `/review commit abc123` - review specific commit
 * - `/review folder src docs` - review specific folders/files (snapshot, not diff)
 * - `/review` selector includes Add/Remove custom review instructions (applies to all modes)
 * - `/review --extra "focus on performance regressions"` - add extra review instruction (works with any mode)
 *
 * Project-specific review guidelines:
 * - If a REVIEW_GUIDELINES.md file exists in the same directory as .pi,
 *   its contents are appended to the review prompt.
 * - A guidelines file that exists but cannot be read is reported as a warning
 *   (TUI notice plus a note in the prompt) instead of being ignored.
 *
 * Note: PR review requires a clean working tree (no uncommitted changes to tracked files).
 *
 * The target layer (ReviewTarget model, git plumbing, preset selector with
 * the Custom Instructions / Loop Fixing toggles, and direct-argument
 * parsing) lives in lib/review-target.ts and is shared with the
 * /security-review extension. This file owns the review
 * rubric, prompt templates, project guidelines loading, session state,
 * loop fixing, and /end-review.
 */

import type {
    ExtensionAPI,
    ExtensionContext,
    ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { BorderedLoader } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import path from "node:path";
import { promises as fs } from "node:fs";

import {
    applyUncommittedWorktree,
    buildTargetFocusPrompt,
    getUserFacingHint,
    makeCustomInstructionsToggle,
    resolveReviewTarget,
    type ReviewTarget,
    showTargetSelector,
} from "./lib/review-target.ts";
// State to track fresh session review (where we branched from).
// Module-level state means only one review can be active at a time.
// This is intentional - the UI and /end-review command assume a single active review.
let reviewOriginId: string | undefined;
let endReviewInProgress = false;
let reviewLoopFixingEnabled = false;
let reviewCustomInstructions: string | undefined;
let reviewLoopInProgress = false;

const REVIEW_STATE_TYPE = "review-session";
const REVIEW_ANCHOR_TYPE = "review-anchor";
const REVIEW_SETTINGS_TYPE = "review-settings";
const REVIEW_LOOP_MAX_ITERATIONS = 10;
const REVIEW_LOOP_START_TIMEOUT_MS = 15000;
const REVIEW_LOOP_START_POLL_MS = 50;

type ReviewSessionState = {
    active: boolean;
    originId?: string;
};

type ReviewSettingsState = {
    loopFixingEnabled?: boolean;
    customInstructions?: string;
};

/** Persisted settings resolved to the values the extension actually uses. */
type ResolvedReviewSettings = {
    loopFixingEnabled: boolean;
    customInstructions?: string;
};

function setReviewWidget(ctx: ExtensionContext, active: boolean) {
    if (!ctx.hasUI) return;
    if (!active) {
        ctx.ui.setWidget("review", undefined);
        return;
    }

    ctx.ui.setWidget("review", (_tui, theme) => {
        let message = "Review session active, return with /end-review";
        if (reviewLoopInProgress) {
            message = "Review session active (loop fixing running)";
        } else if (reviewLoopFixingEnabled) {
            message =
                "Review session active (loop fixing enabled), return with /end-review";
        }
        const text = new Text(theme.fg("warning", message), 0, 0);
        return {
            render(width: number) {
                return text.render(width);
            },
            invalidate() {
                text.invalidate();
            },
        };
    });
}

function getReviewState(ctx: ExtensionContext): ReviewSessionState | undefined {
    let state: ReviewSessionState | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type === "custom" && entry.customType === REVIEW_STATE_TYPE) {
            state = entry.data as ReviewSessionState | undefined;
        }
    }

    return state;
}

function applyReviewState(ctx: ExtensionContext) {
    const state = getReviewState(ctx);

    if (state?.active && state.originId) {
        reviewOriginId = state.originId;
        setReviewWidget(ctx, true);
        return;
    }

    reviewOriginId = undefined;
    setReviewWidget(ctx, false);
}

function getReviewSettings(ctx: ExtensionContext): ResolvedReviewSettings {
    let state: ReviewSettingsState | undefined;
    for (const entry of ctx.sessionManager.getEntries()) {
        if (
            entry.type === "custom" &&
            entry.customType === REVIEW_SETTINGS_TYPE
        ) {
            state = entry.data as ReviewSettingsState | undefined;
        }
    }

    return {
        loopFixingEnabled: state?.loopFixingEnabled === true,
        customInstructions: state?.customInstructions?.trim() || undefined,
    };
}

function applyReviewSettings(ctx: ExtensionContext) {
    const settings = getReviewSettings(ctx);
    reviewLoopFixingEnabled = settings.loopFixingEnabled;
    reviewCustomInstructions = settings.customInstructions;
}

function parseMarkdownHeading(
    line: string,
): { level: number; title: string } | null {
    const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*$/);
    if (!headingMatch) {
        return null;
    }

    const rawTitle = headingMatch[2].replace(/\s+#+\s*$/, "").trim();
    return {
        level: headingMatch[1].length,
        title: rawTitle,
    };
}

/** Strip markdown emphasis/code markers so heading text can be matched. */
function normalizeHeadingTitle(title: string): string {
    return title.replace(/[*_`]/g, "").trim();
}

function getFindingsSectionBounds(
    lines: string[],
): { start: number; end: number } | null {
    let start = -1;
    let findingsHeadingLevel: number | null = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const heading = parseMarkdownHeading(line);
        if (heading && /^findings\b/i.test(heading.title)) {
            start = i + 1;
            findingsHeadingLevel = heading.level;
            break;
        }
        if (/^\s*findings\s*:?\s*$/i.test(line)) {
            start = i + 1;
            break;
        }
    }

    if (start < 0) {
        return null;
    }

    let end = lines.length;
    for (let i = start; i < lines.length; i++) {
        const line = lines[i];
        const heading = parseMarkdownHeading(line);
        if (heading) {
            const normalizedTitle = normalizeHeadingTitle(heading.title);
            if (
                /^(review scope|verdict|overall verdict|fix queue|constraints(?:\s*&\s*preferences)?)\b:?/i.test(
                    normalizedTitle,
                )
            ) {
                end = i;
                break;
            }

            if (/\[P[0-3]\]/i.test(heading.title)) {
                continue;
            }

            if (
                findingsHeadingLevel !== null &&
                heading.level <= findingsHeadingLevel
            ) {
                end = i;
                break;
            }
        }

        if (
            /^\s*(review scope|verdict|overall verdict|fix queue|constraints(?:\s*&\s*preferences)?)\b:?/i.test(
                line,
            )
        ) {
            end = i;
            break;
        }
    }

    return { start, end };
}

function isLikelyFindingLine(line: string): boolean {
    if (!/\[P[0-3]\]/i.test(line)) {
        return false;
    }

    if (/^\s*(?:[-*+]|(?:\d+)[.)]|#{1,6})\s+priority\s+tag\b/i.test(line)) {
        return false;
    }

    if (
        /^\s*(?:[-*+]|(?:\d+)[.)]|#{1,6})\s+\[P[0-3]\]\s*-\s*(?:drop everything|urgent|normal|low|nice to have)\b/i.test(
            line,
        )
    ) {
        return false;
    }

    const allPriorityTags = line.match(/\[P[0-3]\]/gi) ?? [];
    if (allPriorityTags.length > 1) {
        return false;
    }

    if (/^\s*(?:[-*+]|(?:\d+)[.)])\s+/.test(line)) {
        return true;
    }

    if (/^\s*#{1,6}\s+/.test(line)) {
        return true;
    }

    if (/^\s*(?:\*\*|__)?\[P[0-3]\](?:\*\*|__)?(?=\s|:|-)/i.test(line)) {
        return true;
    }

    return false;
}

function normalizeVerdictValue(value: string): string {
    return value
        .trim()
        .replace(/^[-*+]\s*/, "")
        .replace(/^['"`]+|['"`]+$/g, "")
        .toLowerCase();
}

function isNeedsAttentionVerdictValue(value: string): boolean {
    const normalized = normalizeVerdictValue(value);
    if (!normalized.includes("needs attention")) {
        return false;
    }

    if (/\bnot\s+needs\s+attention\b/.test(normalized)) {
        return false;
    }

    // Reject rubric/choice phrasing like "correct or needs attention", but
    // keep legitimate verdict text that may contain unrelated "or".
    if (/\bcorrect\b/.test(normalized) && /\bor\b/.test(normalized)) {
        return false;
    }

    return true;
}

function hasNeedsAttentionVerdict(messageText: string): boolean {
    const lines = messageText.split(/\r?\n/);

    for (const line of lines) {
        // The class must be spelled `[-*+]`: with the dash between `*` and `+`
        // it is a range operator, so a dash bullet never matches and
        // "- Verdict: needs attention" gets dropped. The optional bold markers
        // cover `**Verdict:**` and `**Verdict**:`, which the plain form missed.
        const inlineMatch = line.match(
            /^\s*(?:[-*+]\s*)?(?:\*\*|__)?(?:overall\s+)?verdict(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.+)$/i,
        );
        if (inlineMatch && isNeedsAttentionVerdictValue(inlineMatch[1])) {
            return true;
        }
    }

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const heading = parseMarkdownHeading(line);

        let verdictLevel: number | null = null;
        if (heading) {
            const normalizedHeading = normalizeHeadingTitle(heading.title);
            if (!/^(?:overall\s+)?verdict\b/i.test(normalizedHeading)) {
                continue;
            }
            verdictLevel = heading.level;
        } else if (!/^\s*(?:overall\s+)?verdict\s*:?\s*$/i.test(line)) {
            continue;
        }

        for (let j = i + 1; j < lines.length; j++) {
            const verdictLine = lines[j];
            const nextHeading = parseMarkdownHeading(verdictLine);
            if (nextHeading) {
                const normalizedNextHeading = normalizeHeadingTitle(
                    nextHeading.title,
                );
                if (
                    verdictLevel === null ||
                    nextHeading.level <= verdictLevel
                ) {
                    break;
                }
                if (
                    /^(review scope|findings|fix queue|constraints(?:\s*&\s*preferences)?)\b:?/i.test(
                        normalizedNextHeading,
                    )
                ) {
                    break;
                }
            }

            const trimmed = verdictLine.trim();
            if (!trimmed) {
                continue;
            }

            if (isNeedsAttentionVerdictValue(trimmed)) {
                return true;
            }

            if (/\bcorrect\b/i.test(normalizeVerdictValue(trimmed))) {
                break;
            }
        }
    }

    return false;
}

function hasBlockingReviewFindings(messageText: string): boolean {
    const lines = messageText.split(/\r?\n/);
    const bounds = getFindingsSectionBounds(lines);
    const candidateLines = bounds
        ? lines.slice(bounds.start, bounds.end)
        : lines;

    let inCodeFence = false;
    let foundTaggedFinding = false;
    for (const line of candidateLines) {
        if (/^\s*```/.test(line)) {
            inCodeFence = !inCodeFence;
            continue;
        }
        if (inCodeFence) {
            continue;
        }

        if (!isLikelyFindingLine(line)) {
            continue;
        }

        foundTaggedFinding = true;
        if (/\[(P0|P1|P2)\]/i.test(line)) {
            return true;
        }
    }

    // A review that tagged anything only blocks through P0-P2; only an
    // untagged report falls back to its verdict.
    if (foundTaggedFinding) {
        return false;
    }

    return hasNeedsAttentionVerdict(messageText);
}

// Prompts (adapted from Codex)
const UNCOMMITTED_PROMPT =
    "Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.";

const LOCAL_CHANGES_REVIEW_INSTRUCTIONS =
    "Also include local working-tree changes (staged, unstaged, and untracked files) from this branch. Use `git status --porcelain`, `git diff`, `git diff --staged`, and `git ls-files --others --exclude-standard` so local fixes are part of this review cycle.";

const BASE_BRANCH_PROMPT_WITH_MERGE_BASE =
    "Review the code changes against the base branch '{baseBranch}'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes relative to {baseBranch}. Provide prioritized, actionable findings.";

const BASE_BRANCH_PROMPT_FALLBACK =
    'Review the code changes against the base branch \'{branch}\'. Start by finding the merge diff between the current branch and {branch}\'s upstream e.g. (`git merge-base HEAD "$(git rev-parse --abbrev-ref "{branch}@{upstream}")"`), then run `git diff` against that SHA to see what changes we would merge into the {branch} branch. Provide prioritized, actionable findings.';

const COMMIT_PROMPT_WITH_TITLE =
    'Review the code changes introduced by commit {sha} ("{title}"). Provide prioritized, actionable findings.';

const COMMIT_PROMPT =
    "Review the code changes introduced by commit {sha}. Provide prioritized, actionable findings.";

const PULL_REQUEST_PROMPT =
    "Review pull request #{prNumber} (\"{title}\") against the base branch '{baseBranch}'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes that would be merged. Provide prioritized, actionable findings.";

const PULL_REQUEST_PROMPT_FALLBACK =
    "Review pull request #{prNumber} (\"{title}\") against the base branch '{baseBranch}'. Start by finding the merge base between the current branch and {baseBranch} (e.g., `git merge-base HEAD {baseBranch}`), then run `git diff` against that SHA to see the changes that would be merged. Provide prioritized, actionable findings.";

const FOLDER_REVIEW_PROMPT =
    "Review the code in the following paths: {paths}. This is a snapshot review (not a diff). Read the files directly in these paths and provide prioritized, actionable findings.";

// The reviewer must do the review itself: the reviewer_spawn tool and the
// review skill both advertise this exact task, and a delegated report breaks
// loop fixing, which only reads the last assistant message.
const SELF_REVIEW_INSTRUCTIONS =
    "Perform this review yourself in this session; do not delegate it to a subagent.";

// The detailed review rubric (adapted from Codex's review_prompt.md)
const REVIEW_RUBRIC = `# Review Guidelines

You are acting as a code reviewer for a proposed code change made by another engineer.

Below are default guidelines for determining what to flag. These are not the final word — if you encounter more specific guidelines elsewhere (in a developer message, user message, file, or project review guidelines appended below), those override these general instructions.

## Determining what to flag

Flag issues that:
1. Meaningfully impact the accuracy, performance, security, or maintainability of the code.
2. Are discrete and actionable (not general issues or multiple combined issues).
3. Don't demand rigor inconsistent with the rest of the codebase.
4. Were introduced in the changes being reviewed (not pre-existing bugs).
5. The author would likely fix if aware of them.
6. Don't rely on unstated assumptions about the codebase or author's intent.
7. Have provable impact on other parts of the code — it is not enough to speculate that a change may disrupt another part, you must identify the parts that are provably affected.
8. Are clearly not intentional changes by the author.
9. Be particularly careful with untrusted user input and follow the specific guidelines to review.
10. Treat silent local error recovery (especially parsing/IO/network fallbacks) as high-signal review candidates unless there is explicit boundary-level justification.

## Untrusted User Input

1. Be careful with open redirects, they must always be checked to only go to trusted domains (?next_page=...)
2. Always flag SQL that is not parametrized
3. In systems with user supplied URL input, http fetches always need to be protected against access to local resources (intercept DNS resolver!)
4. Escape, don't sanitize if you have the option (eg: HTML escaping)

## Comment guidelines

1. Be clear about why the issue is a problem.
2. Communicate severity appropriately - don't exaggerate.
3. Be brief - at most 1 paragraph.
4. Keep code snippets under 3 lines, wrapped in inline code or code blocks.
5. Use \`\`\`suggestion blocks ONLY for concrete replacement code (minimal lines; no commentary inside the block). Preserve the exact leading whitespace of the replaced lines.
6. Explicitly state scenarios/environments where the issue arises.
7. Use a matter-of-fact tone - helpful AI assistant, not accusatory.
8. Write for quick comprehension without close reading.
9. Avoid excessive flattery or unhelpful phrases like "Great job...".

## Review priorities

1. Surface critical non-blocking human callouts (migrations, dependency churn, auth/permissions, compatibility, destructive operations) at the end.
2. Prefer simple, direct solutions over wrappers or abstractions without clear value.
3. Treat back pressure handling as critical to system stability.
4. Apply system-level thinking; flag changes that increase operational risk or on-call wakeups.
5. Ensure that errors are always checked against codes or stable identifiers, never error messages.

## Fail-fast error handling (strict)

When reviewing added or modified error handling, default to fail-fast behavior.

1. Evaluate every new or changed \`try/catch\`: identify what can fail and why local handling is correct at that exact layer.
2. Prefer propagation over local recovery. If the current scope cannot fully recover while preserving correctness, rethrow (optionally with context) instead of returning fallbacks.
3. Flag catch blocks that hide failure signals (e.g. returning \`null\`/\`[]\`/\`false\`, swallowing JSON parse failures, logging-and-continue, or “best effort” silent recovery).
4. JSON parsing/decoding should fail loudly by default. Quiet fallback parsing is only acceptable with an explicit compatibility requirement and clear tested behavior.
5. Boundary handlers (HTTP routes, CLI entrypoints, supervisors) may translate errors, but must not pretend success or silently degrade.
6. If a catch exists only to satisfy lint/style without real handling, treat it as a bug.
7. When uncertain, prefer crashing fast over silent degradation.

## Required human callouts (non-blocking, at the very end)

After findings/verdict, you MUST append this final section:

## Human Reviewer Callouts (Non-Blocking)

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

## Priority levels

Tag each finding with a priority level in the title:
- [P0] - Drop everything to fix. Blocking release/operations. Only for universal issues that do not depend on assumptions about inputs.
- [P1] - Urgent. Should be addressed in the next cycle.
- [P2] - Normal. To be fixed eventually.
- [P3] - Low. Nice to have.

## Output format

Provide your findings in a clear, structured format:
1. List each finding with its priority tag, file location, and explanation.
2. Findings must reference locations that overlap with the actual diff — don't flag pre-existing code.
3. Keep line references as short as possible (avoid ranges over 5-10 lines; pick the most suitable subrange).
4. Provide an overall verdict: "correct" (no blocking issues) or "needs attention" (has blocking issues).
5. Ignore trivial style issues unless they obscure meaning or violate documented standards.
6. Do not generate a full PR fix — only flag issues and optionally provide short suggestion blocks.
7. End with the required "Human Reviewer Callouts (Non-Blocking)" section and all applicable bold callouts (no yes/no).
8. Response in chinese.

Output all findings the author would fix if they knew about them. If there are no qualifying findings, explicitly state the code looks good. Don't stop at the first finding - list every qualifying issue. Then append the required non-blocking callouts section.`;

/** Nearest-ancestor project review guidelines, or why they are unavailable. */
export type ProjectReviewGuidelines =
    | { kind: "text"; text: string }
    | { kind: "none" }
    | { kind: "unreadable"; warning: string };

export async function loadProjectReviewGuidelines(
    cwd: string,
): Promise<ProjectReviewGuidelines> {
    let currentDir = path.resolve(cwd);

    while (true) {
        const piDir = path.join(currentDir, ".pi");
        const guidelinesPath = path.join(currentDir, "REVIEW_GUIDELINES.md");

        // A directory that cannot be stat'ed cannot be shown to be a project
        // root, so the walk stops quietly instead of guessing: ENOENT is the
        // ordinary "keep walking" case, and an unreadable ancestor cannot be
        // probed for guidelines anyway.
        const piStats = await fs.stat(piDir).catch(() => null);
        if (piStats?.isDirectory()) {
            const guidelineStats = await fs
                .stat(guidelinesPath)
                .catch(() => null);
            if (guidelineStats?.isFile()) {
                try {
                    const content = await fs.readFile(guidelinesPath, "utf8");
                    const trimmed = content.trim();
                    return trimmed
                        ? { kind: "text", text: trimmed }
                        : { kind: "none" };
                } catch (error) {
                    // A declared guidelines file that cannot be read is not the
                    // same as no file: the review would silently skip the
                    // project's rules, so report the failure instead of a clean
                    // absence.
                    const code =
                        (error as NodeJS.ErrnoException).code ?? "unknown";
                    return {
                        kind: "unreadable",
                        warning: `Found ${guidelinesPath} but could not read it (${code}). Running the review without this project's guidelines.`,
                    };
                }
            }
            return { kind: "none" };
        }

        const parentDir = path.dirname(currentDir);
        if (parentDir === currentDir) {
            return { kind: "none" };
        }
        currentDir = parentDir;
    }
}

/**
 * Build the review prompt based on target
 */
async function buildReviewPrompt(
    pi: ExtensionAPI,
    target: ReviewTarget,
    options?: { includeLocalChanges?: boolean },
): Promise<string> {
    const prompt = await buildTargetFocusPrompt(pi, target, {
        uncommitted: UNCOMMITTED_PROMPT,
        baseBranchWithMergeBase: BASE_BRANCH_PROMPT_WITH_MERGE_BASE,
        baseBranchFallback: BASE_BRANCH_PROMPT_FALLBACK,
        commitWithTitle: COMMIT_PROMPT_WITH_TITLE,
        commit: COMMIT_PROMPT,
        pullRequestWithMergeBase: PULL_REQUEST_PROMPT,
        pullRequestFallback: PULL_REQUEST_PROMPT_FALLBACK,
        folder: FOLDER_REVIEW_PROMPT,
    });
    const includeLocalChanges = options?.includeLocalChanges === true;
    return includeLocalChanges &&
        (target.type === "baseBranch" || target.type === "pullRequest")
        ? `${prompt} ${LOCAL_CHANGES_REVIEW_INSTRUCTIONS}`
        : prompt;
}

/**
 * Assemble the full review prompt (rubric + target focus + shared custom
 * instructions + extra instruction + project guidelines). Used by the
 * interactive review path (executeReview).
 */
export async function buildFullReviewPrompt(
    pi: ExtensionAPI,
    cwd: string,
    target: ReviewTarget,
    options?: { includeLocalChanges?: boolean; extraInstruction?: string },
): Promise<{ prompt: string; guidelinesWarning?: string }> {
    const [prompt, projectGuidelines] = await Promise.all([
        buildReviewPrompt(pi, target, {
            includeLocalChanges: options?.includeLocalChanges === true,
        }),
        loadProjectReviewGuidelines(cwd),
    ]);

    // Combine the review rubric with the specific prompt
    let fullPrompt = `${SELF_REVIEW_INSTRUCTIONS}\n\n${REVIEW_RUBRIC}\n\n---\n\nPlease perform a code review with the following focus:\n\n${prompt}`;

    if (reviewCustomInstructions) {
        fullPrompt += `\n\nShared custom review instructions (applies to all reviews):\n\n${reviewCustomInstructions}`;
    }

    if (options?.extraInstruction?.trim()) {
        fullPrompt += `\n\nAdditional user-provided review instruction:\n\n${options.extraInstruction.trim()}`;
    }

    if (projectGuidelines.kind === "text") {
        fullPrompt += `\n\nThis project has additional instructions for code reviews:\n\n${projectGuidelines.text}`;
    } else if (projectGuidelines.kind === "unreadable") {
        // The reviewing model is the only party that can hedge its verdict, so
        // tell it as well; the caller's TUI notice scrolls away as soon as the
        // review turn starts streaming.
        fullPrompt += `\n\nNote: ${projectGuidelines.warning} Mention this in your review output.`;
    }

    return {
        prompt: fullPrompt,
        guidelinesWarning:
            projectGuidelines.kind === "unreadable"
                ? projectGuidelines.warning
                : undefined,
    };
}

type AssistantSnapshot = {
    id: string;
    text: string;
    stopReason?: string;
};

function extractAssistantTextContent(content: unknown): string {
    if (typeof content === "string") {
        return content.trim();
    }

    if (!Array.isArray(content)) {
        return "";
    }

    const textParts = content
        .filter((part): part is { type: "text"; text: string } =>
            Boolean(
                part &&
                typeof part === "object" &&
                "type" in part &&
                part.type === "text" &&
                "text" in part,
            ),
        )
        .map((part) => part.text);
    return textParts.join("\n").trim();
}

function getLastAssistantSnapshot(
    ctx: ExtensionContext,
): AssistantSnapshot | null {
    const entries = ctx.sessionManager.getBranch();
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.type !== "message" || entry.message.role !== "assistant") {
            continue;
        }

        const assistantMessage = entry.message as {
            content?: unknown;
            stopReason?: string;
        };
        return {
            id: entry.id,
            text: extractAssistantTextContent(assistantMessage.content),
            stopReason: assistantMessage.stopReason,
        };
    }

    return null;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLoopTurnToStart(
    ctx: ExtensionContext,
    previousAssistantId?: string,
): Promise<boolean> {
    const deadline = Date.now() + REVIEW_LOOP_START_TIMEOUT_MS;

    while (Date.now() < deadline) {
        const lastAssistantId = getLastAssistantSnapshot(ctx)?.id;
        if (
            !ctx.isIdle() ||
            ctx.hasPendingMessages() ||
            (lastAssistantId && lastAssistantId !== previousAssistantId)
        ) {
            return true;
        }
        await sleep(REVIEW_LOOP_START_POLL_MS);
    }

    return false;
}

type LoopStopNotice = {
    severity: "warning" | "error";
    message: string;
};

/**
 * Turn an abnormal stop reason from a looped pass into the notice to show.
 * `passLabel` names the pass in the message ("review" or "fix pass").
 */
function describeLoopStop(
    stopReason: string | undefined,
    passLabel: string,
): LoopStopNotice | null {
    switch (stopReason) {
        case "aborted":
            return {
                severity: "warning",
                message: `Loop fixing stopped: ${passLabel} was aborted.`,
            };
        case "error":
            return {
                severity: "error",
                message: `Loop fixing stopped: ${passLabel} failed with an error.`,
            };
        case "length":
            return {
                severity: "warning",
                message: `Loop fixing stopped: ${passLabel} output was truncated (stopReason=length).`,
            };
        default:
            return null;
    }
}

const TOGGLE_LOOP_FIXING_VALUE = "toggleLoopFixing" as const;

export default function reviewExtension(pi: ExtensionAPI) {
    function persistReviewSettings() {
        pi.appendEntry(REVIEW_SETTINGS_TYPE, {
            loopFixingEnabled: reviewLoopFixingEnabled,
            customInstructions: reviewCustomInstructions,
        });
    }

    function setReviewLoopFixingEnabled(enabled: boolean) {
        reviewLoopFixingEnabled = enabled;
        persistReviewSettings();
    }

    function setReviewCustomInstructions(instructions: string | undefined) {
        reviewCustomInstructions = instructions?.trim() || undefined;
        persistReviewSettings();
    }

    function applyAllReviewState(ctx: ExtensionContext) {
        applyReviewSettings(ctx);
        applyReviewState(ctx);
    }

    pi.on("session_start", (_event, ctx) => {
        applyAllReviewState(ctx);
    });

    pi.on("session_tree", (_event, ctx) => {
        applyAllReviewState(ctx);
    });

    /**
     * Show the review preset selector (shared target layer from
     * lib/review-target.ts) with the Custom Instructions and Loop Fixing
     * toggles as extra items.
     */
    async function showReviewSelector(
        ctx: ExtensionContext,
    ): Promise<ReviewTarget | null> {
        return showTargetSelector(pi, ctx, {
            extraItems: () => [
                makeCustomInstructionsToggle(ctx, {
                    get: () => reviewCustomInstructions,
                    set: setReviewCustomInstructions,
                    noun: "review",
                    scope: "review modes",
                }),
                {
                    value: TOGGLE_LOOP_FIXING_VALUE,
                    label: reviewLoopFixingEnabled
                        ? "Disable Loop Fixing"
                        : "Enable Loop Fixing",
                    description: reviewLoopFixingEnabled
                        ? "(currently on)"
                        : "(currently off)",
                    onSelect: async () => {
                        const nextEnabled = !reviewLoopFixingEnabled;
                        setReviewLoopFixingEnabled(nextEnabled);
                        ctx.ui.notify(
                            nextEnabled
                                ? "Loop fixing enabled"
                                : "Loop fixing disabled",
                            "info",
                        );
                        return true;
                    },
                },
            ],
        });
    }

    /**
     * Execute the review
     */
    async function executeReview(
        ctx: ExtensionCommandContext,
        target: ReviewTarget,
        useFreshSession: boolean,
        options?: { includeLocalChanges?: boolean; extraInstruction?: string },
    ): Promise<boolean> {
        // Check if we're already in a review
        if (reviewOriginId) {
            ctx.ui.notify(
                "Already in a review. Use /end-review to finish first.",
                "warning",
            );
            return false;
        }

        // Handle fresh session mode
        if (useFreshSession) {
            // Store current position (where we'll return to).
            // In an empty session there is no leaf yet, so create a lightweight anchor first.
            let originId = ctx.sessionManager.getLeafId() ?? undefined;
            if (!originId) {
                pi.appendEntry(REVIEW_ANCHOR_TYPE, {
                    createdAt: new Date().toISOString(),
                });
                originId = ctx.sessionManager.getLeafId() ?? undefined;
            }
            if (!originId) {
                ctx.ui.notify("Failed to determine review origin.", "error");
                return false;
            }
            reviewOriginId = originId;

            // Keep a local copy so session_tree events during navigation don't wipe it
            const lockedOriginId = originId;

            // Find the first user message in the session.
            // If none exists (e.g. brand-new session), we'll stay on the current leaf.
            const entries = ctx.sessionManager.getEntries();
            const firstUserMessage = entries.find(
                (e) => e.type === "message" && e.message.role === "user",
            );

            if (firstUserMessage) {
                // Navigate to first user message to create a new branch from that point
                // Label it as "code-review" so it's visible in the tree
                try {
                    const result = await ctx.navigateTree(firstUserMessage.id, {
                        summarize: false,
                        label: "code-review",
                    });
                    if (result.cancelled) {
                        reviewOriginId = undefined;
                        return false;
                    }
                } catch (error) {
                    // Clean up state if navigation fails
                    reviewOriginId = undefined;
                    ctx.ui.notify(
                        `Failed to start review: ${error instanceof Error ? error.message : String(error)}`,
                        "error",
                    );
                    return false;
                }

                // Clear the editor (navigating to user message fills it with the message text)
                ctx.ui.setEditorText("");
            }

            // Restore origin after navigation events (session_tree can reset it)
            reviewOriginId = lockedOriginId;

            // Show widget indicating review is active
            setReviewWidget(ctx, true);

            // Persist review state so tree navigation can restore/reset it
            pi.appendEntry(REVIEW_STATE_TYPE, {
                active: true,
                originId: lockedOriginId,
            });
        }

        const { prompt: fullPrompt, guidelinesWarning } =
            await buildFullReviewPrompt(pi, ctx.cwd, target, {
                includeLocalChanges: options?.includeLocalChanges,
                extraInstruction: options?.extraInstruction,
            });
        if (guidelinesWarning) ctx.ui.notify(guidelinesWarning, "warning");
        const hint = getUserFacingHint(target);

        const modeHint = useFreshSession ? " (fresh session)" : "";
        ctx.ui.notify(`Starting review: ${hint}${modeHint}`, "info");

        // Send as a user message that triggers a turn
        pi.sendUserMessage(fullPrompt);
        return true;
    }

    function isLoopCompatibleTarget(target: ReviewTarget): boolean {
        return target.type !== "commit";
    }

    async function runLoopFixingReview(
        ctx: ExtensionCommandContext,
        target: ReviewTarget,
        extraInstruction?: string,
    ): Promise<void> {
        if (reviewLoopInProgress) {
            ctx.ui.notify("Loop fixing review is already running.", "warning");
            return;
        }

        reviewLoopInProgress = true;
        setReviewWidget(ctx, Boolean(reviewOriginId));
        try {
            ctx.ui.notify(
                "Loop fixing enabled: using Empty branch mode and cycling until no blocking findings remain.",
                "info",
            );

            for (let pass = 1; pass <= REVIEW_LOOP_MAX_ITERATIONS; pass++) {
                const reviewBaselineAssistantId =
                    getLastAssistantSnapshot(ctx)?.id;
                const started = await executeReview(ctx, target, true, {
                    includeLocalChanges: true,
                    extraInstruction,
                });
                if (!started) {
                    ctx.ui.notify(
                        "Loop fixing stopped before starting the review pass.",
                        "warning",
                    );
                    return;
                }

                const reviewTurnStarted = await waitForLoopTurnToStart(
                    ctx,
                    reviewBaselineAssistantId,
                );
                if (!reviewTurnStarted) {
                    ctx.ui.notify(
                        "Loop fixing stopped: review pass did not start in time.",
                        "error",
                    );
                    return;
                }

                await ctx.waitForIdle();

                const reviewSnapshot = getLastAssistantSnapshot(ctx);
                if (
                    !reviewSnapshot ||
                    reviewSnapshot.id === reviewBaselineAssistantId
                ) {
                    ctx.ui.notify(
                        "Loop fixing stopped: could not read the review result.",
                        "warning",
                    );
                    return;
                }

                const reviewStop = describeLoopStop(
                    reviewSnapshot.stopReason,
                    "review",
                );
                if (reviewStop) {
                    ctx.ui.notify(reviewStop.message, reviewStop.severity);
                    return;
                }

                if (!hasBlockingReviewFindings(reviewSnapshot.text)) {
                    const finalized = await executeEndReviewAction(
                        ctx,
                        "returnAndSummarize",
                        {
                            showSummaryLoader: true,
                            notifySuccess: false,
                        },
                    );
                    if (finalized !== "ok") {
                        return;
                    }

                    ctx.ui.notify(
                        "Loop fixing complete: no blocking findings remain.",
                        "info",
                    );
                    return;
                }

                ctx.ui.notify(
                    `Loop fixing pass ${pass}: found blocking findings, returning to fix them...`,
                    "info",
                );

                const fixBaselineAssistantId =
                    getLastAssistantSnapshot(ctx)?.id;
                const sentFixPrompt = await executeEndReviewAction(
                    ctx,
                    "returnAndFix",
                    {
                        showSummaryLoader: true,
                        notifySuccess: false,
                    },
                );
                if (sentFixPrompt !== "ok") {
                    return;
                }

                const fixTurnStarted = await waitForLoopTurnToStart(
                    ctx,
                    fixBaselineAssistantId,
                );
                if (!fixTurnStarted) {
                    ctx.ui.notify(
                        "Loop fixing stopped: fix pass did not start in time.",
                        "error",
                    );
                    return;
                }

                await ctx.waitForIdle();

                const fixSnapshot = getLastAssistantSnapshot(ctx);
                if (!fixSnapshot || fixSnapshot.id === fixBaselineAssistantId) {
                    ctx.ui.notify(
                        "Loop fixing stopped: could not read the fix pass result.",
                        "warning",
                    );
                    return;
                }

                const fixStop = describeLoopStop(
                    fixSnapshot.stopReason,
                    "fix pass",
                );
                if (fixStop) {
                    ctx.ui.notify(fixStop.message, fixStop.severity);
                    return;
                }
            }

            ctx.ui.notify(
                `Loop fixing stopped after ${REVIEW_LOOP_MAX_ITERATIONS} passes (safety limit reached).`,
                "warning",
            );
        } finally {
            reviewLoopInProgress = false;
            setReviewWidget(ctx, Boolean(reviewOriginId));
        }
    }

    // Register the /review command
    pi.registerCommand("review", {
        description:
            "Review code changes (PR, uncommitted, branch, commit, or folder)",
        handler: async (args, ctx) => {
            if (!ctx.hasUI) {
                ctx.ui.notify("Review requires interactive mode", "error");
                return;
            }

            if (reviewLoopInProgress) {
                ctx.ui.notify(
                    "Loop fixing review is already running.",
                    "warning",
                );
                return;
            }

            // Check if we're already in a review
            if (reviewOriginId) {
                ctx.ui.notify(
                    "Already in a review. Use /end-review to finish first.",
                    "warning",
                );
                return;
            }

            const resolved = await resolveReviewTarget(pi, ctx, args, {
                commandLabel: "review",
                selectTarget: showReviewSelector,
            });
            if (resolved.status !== "ok") {
                if (resolved.status === "cancelled") {
                    ctx.ui.notify("Review cancelled", "info");
                }
                return;
            }

            let target: ReviewTarget | null = resolved.target;
            const fromSelector = resolved.fromSelector;
            const extraInstruction = resolved.extraInstruction;

            while (true) {
                if (!target && fromSelector) {
                    target = await showReviewSelector(ctx);
                    // Targets picked from the re-opened selector need the
                    // same worktree treatment as the initial resolution.
                    if (target) {
                        const applied = await applyUncommittedWorktree(
                            pi,
                            ctx,
                            target,
                        );
                        if (applied.status === "ok") {
                            target = applied.target;
                        } else {
                            // Cancelled: land back on the preset selector.
                            target = null;
                            continue;
                        }
                    }
                }

                if (!target) {
                    ctx.ui.notify("Review cancelled", "info");
                    return;
                }

                if (
                    reviewLoopFixingEnabled &&
                    !isLoopCompatibleTarget(target)
                ) {
                    ctx.ui.notify(
                        "Loop mode does not work with commit review.",
                        "error",
                    );
                    if (fromSelector) {
                        target = null;
                        continue;
                    }
                    return;
                }

                if (reviewLoopFixingEnabled) {
                    await runLoopFixingReview(ctx, target, extraInstruction);
                    return;
                }

                // Always ask which mode to run the review in: an empty
                // session differs between fresh (returnable via
                // /end-review) and current semantics.
                const choice = await ctx.ui.select("Start review in:", [
                    "Empty branch",
                    "Current session",
                ]);

                if (choice === undefined) {
                    if (fromSelector) {
                        target = null;
                        continue;
                    }
                    ctx.ui.notify("Review cancelled", "info");
                    return;
                }

                await executeReview(ctx, target, choice === "Empty branch", {
                    extraInstruction,
                });
                return;
            }
        },
    });

    // Custom prompt for review summaries - focuses on preserving actionable findings
    const REVIEW_SUMMARY_PROMPT = `We are leaving a code-review branch and returning to the main coding branch.
Create a structured handoff that can be used immediately to implement fixes.

You MUST summarize the review that happened in this branch so findings can be acted on.
Do not omit findings: include every actionable issue that was identified.

Required sections (in order):

## Review Scope
- What was reviewed (files/paths, changes, and scope)

## Verdict
- "correct" or "needs attention"

## Findings
For EACH finding, include:
- Priority tag ([P0]..[P3]) and short title
- File location (\`path/to/file.ext:line\`)
- Why it matters (brief)
- What should change (brief, actionable)

## Fix Queue
1. Ordered implementation checklist (highest priority first)

## Constraints & Preferences
- Any constraints or preferences mentioned during review
- Or "(none)"

## Human Reviewer Callouts (Non-Blocking)
Include only applicable callouts (no yes/no lines):
- **This change adds a database migration:** <files/details>
- **This change introduces a new dependency:** <package(s)/details>
- **This change changes a dependency (or the lockfile):** <files/package(s)/details>
- **This change modifies auth/permission behavior:** <what changed and where>
- **This change introduces backwards-incompatible public schema/API/contract changes:** <what changed and where>
- **This change includes irreversible or destructive operations:** <operation and scope>

If none apply, write "- (none)".

These are informational callouts for humans and are not fix items by themselves.

Preserve exact file paths, function names, and error messages where available.`;

    const REVIEW_FIX_FINDINGS_PROMPT = `Use the latest review summary in this session and implement the review findings now.

Instructions:
1. Treat the summary's Findings/Fix Queue as a checklist.
2. Fix in priority order: P0, P1, then P2 (include P3 if quick and safe).
3. If a finding is invalid/already fixed/not possible right now, briefly explain why and continue.
4. Treat "Human Reviewer Callouts (Non-Blocking)" as informational only; do not convert them into fix tasks unless there is a separate explicit finding.
5. Follow fail-fast error handling: do not add local catch/fallback recovery unless this scope is an explicit boundary that can safely translate the failure.
6. If you add or keep a \`try/catch\`, explain the expected failure mode and either rethrow with context or return a boundary-safe error response.
7. JSON parsing/decoding should fail loudly by default; avoid silent fallback parsing.
8. Run relevant tests/checks for touched code where practical.
9. End with: fixed items, deferred/skipped items (with reasons), and verification results.`;

    type EndReviewAction = "returnOnly" | "returnAndFix" | "returnAndSummarize";
    type EndReviewActionResult = "ok" | "cancelled" | "error";
    type EndReviewActionOptions = {
        showSummaryLoader?: boolean;
        notifySuccess?: boolean;
    };
    /** `null` means the user aborted the loader. */
    type SummaryNavigationResult = { cancelled: boolean; error?: string } | null;

    function getActiveReviewOrigin(ctx: ExtensionContext): string | undefined {
        if (reviewOriginId) {
            return reviewOriginId;
        }

        const state = getReviewState(ctx);
        if (state?.active && state.originId) {
            reviewOriginId = state.originId;
            return reviewOriginId;
        }

        if (state?.active) {
            setReviewWidget(ctx, false);
            pi.appendEntry(REVIEW_STATE_TYPE, { active: false });
            ctx.ui.notify(
                "Review state was missing origin info; cleared review status.",
                "warning",
            );
        }

        return undefined;
    }

    function clearReviewState(ctx: ExtensionContext) {
        setReviewWidget(ctx, false);
        reviewOriginId = undefined;
        pi.appendEntry(REVIEW_STATE_TYPE, { active: false });
    }

    async function navigateWithSummary(
        ctx: ExtensionCommandContext,
        originId: string,
        showLoader: boolean,
    ): Promise<SummaryNavigationResult> {
        const summarizeOptions = {
            summarize: true,
            customInstructions: REVIEW_SUMMARY_PROMPT,
            replaceInstructions: true,
        };

        if (showLoader && ctx.hasUI) {
            return ctx.ui.custom<SummaryNavigationResult>(
                (tui, theme, _kb, done) => {
                    const loader = new BorderedLoader(
                        tui,
                        theme,
                        "Returning and summarizing review branch...",
                    );
                    loader.onAbort = () => done(null);

                    ctx.navigateTree(originId, summarizeOptions)
                        .then(done)
                        .catch((err) =>
                            done({
                                cancelled: false,
                                error:
                                    err instanceof Error
                                        ? err.message
                                        : String(err),
                            }),
                        );

                    return loader;
                },
            );
        }

        try {
            return await ctx.navigateTree(originId, summarizeOptions);
        } catch (error) {
            return {
                cancelled: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    async function executeEndReviewAction(
        ctx: ExtensionCommandContext,
        action: EndReviewAction,
        options: EndReviewActionOptions = {},
    ): Promise<EndReviewActionResult> {
        const originId = getActiveReviewOrigin(ctx);
        if (!originId) {
            if (!getReviewState(ctx)?.active) {
                ctx.ui.notify(
                    "Not in a review branch (use /review first, or review was started in current session mode)",
                    "info",
                );
            }
            return "error";
        }

        const notifySuccess = options.notifySuccess ?? true;

        if (action === "returnOnly") {
            try {
                const result = await ctx.navigateTree(originId, {
                    summarize: false,
                });
                if (result.cancelled) {
                    ctx.ui.notify(
                        "Navigation cancelled. Use /end-review to try again.",
                        "info",
                    );
                    return "cancelled";
                }
            } catch (error) {
                ctx.ui.notify(
                    `Failed to return: ${error instanceof Error ? error.message : String(error)}`,
                    "error",
                );
                return "error";
            }

            clearReviewState(ctx);
            if (notifySuccess) {
                ctx.ui.notify(
                    "Review complete! Returned to original position.",
                    "info",
                );
            }
            return "ok";
        }

        const summaryResult = await navigateWithSummary(
            ctx,
            originId,
            options.showSummaryLoader ?? false,
        );
        if (summaryResult === null) {
            ctx.ui.notify(
                "Summarization cancelled. Use /end-review to try again.",
                "info",
            );
            return "cancelled";
        }

        if (summaryResult.error) {
            ctx.ui.notify(
                `Summarization failed: ${summaryResult.error}`,
                "error",
            );
            return "error";
        }

        if (summaryResult.cancelled) {
            ctx.ui.notify(
                "Navigation cancelled. Use /end-review to try again.",
                "info",
            );
            return "cancelled";
        }

        clearReviewState(ctx);

        if (action === "returnAndSummarize") {
            if (!ctx.ui.getEditorText().trim()) {
                ctx.ui.setEditorText("Act on the review findings");
            }
            if (notifySuccess) {
                ctx.ui.notify(
                    "Review complete! Returned and summarized.",
                    "info",
                );
            }
            return "ok";
        }

        pi.sendUserMessage(REVIEW_FIX_FINDINGS_PROMPT, {
            deliverAs: "followUp",
        });
        if (notifySuccess) {
            ctx.ui.notify(
                "Review complete! Returned and queued a follow-up to fix findings.",
                "info",
            );
        }
        return "ok";
    }

    async function runEndReview(ctx: ExtensionCommandContext): Promise<void> {
        if (!ctx.hasUI) {
            ctx.ui.notify("End-review requires interactive mode", "error");
            return;
        }

        if (reviewLoopInProgress) {
            ctx.ui.notify(
                "Loop fixing review is running. Wait for it to finish.",
                "info",
            );
            return;
        }

        if (endReviewInProgress) {
            ctx.ui.notify("/end-review is already running", "info");
            return;
        }

        endReviewInProgress = true;
        try {
            const choice = await ctx.ui.select("Finish review:", [
                "Return only",
                "Return and fix findings",
                "Return and summarize",
            ]);

            if (choice === undefined) {
                ctx.ui.notify(
                    "Cancelled. Use /end-review to try again.",
                    "info",
                );
                return;
            }

            let action: EndReviewAction = "returnOnly";
            if (choice === "Return and fix findings") {
                action = "returnAndFix";
            } else if (choice === "Return and summarize") {
                action = "returnAndSummarize";
            }

            await executeEndReviewAction(ctx, action, {
                showSummaryLoader: true,
                notifySuccess: true,
            });
        } finally {
            endReviewInProgress = false;
        }
    }

    // Register the /end-review command
    pi.registerCommand("end-review", {
        description: "Complete review and return to original position",
        handler: async (_args, ctx) => {
            await runEndReview(ctx);
        },
    });
}
