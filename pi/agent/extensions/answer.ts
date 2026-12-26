/**
 * Q&A extraction hook - extracts questions from assistant responses
 *
 * Custom interactive TUI for answering questions.
 *
 * Demonstrates the "prompt generator" pattern with custom TUI:
 * 1. /answer command gets the last assistant message
 * 2. Shows a spinner while extracting questions as structured JSON
 * 3. Presents an interactive TUI to navigate and answer questions
 * 4. Submits the compiled answers when done
 */

import { type UserMessage } from "@earendil-works/pi-ai/compat";
import type {
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { BorderedLoader } from "@earendil-works/pi-coding-agent";
import {
    extractJsonObject,
    extractText,
    resolveWorkerModel,
    workerComplete,
} from "./lib/worker.ts";
import {
    type Component,
    Editor,
    type EditorTheme,
    type Focusable,
    Key,
    matchesKey,
    truncateToWidth,
    type TUI,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

// Structured output format for question extraction
interface ExtractedQuestion {
    question: string;
    context?: string;
}

interface ExtractionResult {
    questions: ExtractedQuestion[];
}

type QnAResult =
    | { kind: "submit"; text: string }
    | { kind: "editor"; text: string }
    | null;

const SYSTEM_PROMPT = `You are a question extractor. Given text from a conversation, extract any questions that need answering.

Output a JSON object with this structure:
{
  "questions": [
    {
      "question": "The question text",
      "context": "Optional context that helps answer the question"
    }
  ]
}

Rules:
- Extract all questions that require user input
- Keep questions in the order they appeared
- Be concise with question text
- Include context only when it provides essential information for answering
- If no questions are found, return {"questions": []}
- Preserve the original language of each question exactly as it appeared in the source text

Example output:
{
  "questions": [
    {
      "question": "What is your preferred database?",
      "context": "We can only configure MySQL and PostgreSQL because of what is implemented."
    },
    {
      "question": "Should we use TypeScript or JavaScript?"
    }
  ]
}`;

/**
 * Parse the JSON response from the LLM.
 *
 * Fence stripping and JSON.parse live in extractJsonObject (lib/worker.ts),
 * shared with the other one-shot worker callers. What stays here is the shape:
 * the worker is an untrusted producer, so every question is validated and
 * rebuilt: a null element would crash render() on q.question, and a missing
 * question string would reach the user as "Q: undefined". Anything malformed
 * returns null, which the caller reports as a Bad response. extractJsonObject
 * never throws, so there is no catch here.
 */
function parseExtractionResult(text: string): ExtractionResult | null {
    const parsed = extractJsonObject(text);
    if (typeof parsed !== "object" || parsed === null) return null;

    const { questions: rawQuestions } = parsed as { questions?: unknown };
    if (!Array.isArray(rawQuestions)) return null;

    const questions: ExtractedQuestion[] = [];
    for (const item of rawQuestions) {
        if (typeof item !== "object" || item === null) return null;
        const { question, context } = item as {
            question?: unknown;
            context?: unknown;
        };
        if (typeof question !== "string") return null;
        // null is as good as absent: the renderer already treated a falsy
        // context as none, so normalizing it keeps that behavior.
        if (context === undefined || context === null) {
            questions.push({ question });
            continue;
        }
        if (typeof context !== "string") return null;
        questions.push({ question, context });
    }
    return { questions };
}

/**
 * Interactive Q&A component for answering extracted questions
 */
class QnAComponent implements Component, Focusable {
    private questions: ExtractedQuestion[];
    private answers: string[];
    private currentIndex: number = 0;
    private editor: Editor;
    private tui: TUI;
    private onDone: (result: QnAResult) => void;
    private showingConfirmation: boolean = false;
    private pendingEscape: boolean = false;

    // Cache
    private cachedWidth?: number;
    private cachedLines?: string[];

    // Colors - using proper reset sequences
    private dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
    private bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
    private cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
    private green = (s: string) => `\x1b[32m${s}\x1b[0m`;
    private yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
    private gray = (s: string) => `\x1b[90m${s}\x1b[0m`;

    constructor(
        questions: ExtractedQuestion[],
        tui: TUI,
        onDone: (result: QnAResult) => void,
    ) {
        this.questions = questions;
        this.answers = questions.map(() => "");
        this.tui = tui;
        this.onDone = onDone;

        // Create a minimal theme for the editor
        const editorTheme: EditorTheme = {
            borderColor: this.dim,
            selectList: {
                selectedBg: (s: string) => `\x1b[44m${s}\x1b[0m`,
                matchHighlight: this.cyan,
                itemSecondary: this.gray,
            },
        };

        this.editor = new Editor(tui, editorTheme);
        // Disable the editor's built-in submit (which clears the editor)
        // We'll handle Enter ourselves to preserve the text
        this.editor.disableSubmit = true;
        this.editor.onChange = () => {
            this.invalidate();
            this.tui.requestRender();
        };
    }

    // Focusable: forward focus to the inner editor so it emits the hardware
    // cursor marker (IME candidate window placement). Cached lines were
    // rendered without that marker, so a focus change must drop them.
    get focused(): boolean {
        return this.editor.focused;
    }

    set focused(value: boolean) {
        this.editor.focused = value;
        this.invalidate();
    }

    private saveCurrentAnswer(): void {
        this.answers[this.currentIndex] = this.editor.getExpandedText();
    }

    private navigateTo(index: number): void {
        if (index < 0 || index >= this.questions.length) return;
        this.saveCurrentAnswer();
        this.currentIndex = index;
        this.editor.setText(this.answers[index]);
        this.invalidate();
    }

    private buildResponse(includeNoAnswer: boolean): string {
        this.saveCurrentAnswer();

        // Build the response text
        const parts: string[] = [];
        for (let i = 0; i < this.questions.length; i++) {
            const q = this.questions[i];
            const a =
                this.answers[i].trim() ||
                (includeNoAnswer ? "(no answer)" : "");
            parts.push(`Q: ${q.question}`);
            if (q.context) {
                parts.push(`> ${q.context}`);
            }
            parts.push(`A: ${a}`);
            parts.push("");
        }

        return parts.join("\n").trim();
    }

    private submit(): void {
        this.onDone({ kind: "submit", text: this.buildResponse(true) });
    }

    private switchToEditor(): void {
        this.onDone({ kind: "editor", text: this.buildResponse(false) });
    }

    private cancel(): void {
        this.onDone(null);
    }

    invalidate(): void {
        this.cachedWidth = undefined;
        this.cachedLines = undefined;
    }

    handleInput(data: string): void {
        // Handle confirmation dialog
        if (this.showingConfirmation) {
            if (matchesKey(data, Key.enter) || data.toLowerCase() === "y") {
                this.submit();
                return;
            }
            if (
                matchesKey(data, Key.escape) ||
                matchesKey(data, Key.ctrl("c")) ||
                data.toLowerCase() === "n"
            ) {
                this.showingConfirmation = false;
                this.invalidate();
                this.tui.requestRender();
                return;
            }
            return;
        }

        // Global navigation and commands
        // Esc requires a second press to cancel (guards against accidental
        // exit); Ctrl+C cancels immediately.
        if (matchesKey(data, Key.escape)) {
            if (this.pendingEscape) {
                this.cancel();
                return;
            }
            this.pendingEscape = true;
            this.invalidate();
            this.tui.requestRender();
            return;
        }
        if (matchesKey(data, Key.ctrl("c"))) {
            this.cancel();
            return;
        }

        // Any other key disarms the pending escape
        if (this.pendingEscape) {
            this.pendingEscape = false;
            this.invalidate();
        }

        // Ctrl+E: switch to the full editor with all Q/A as editable text
        if (matchesKey(data, Key.ctrl("e"))) {
            this.switchToEditor();
            return;
        }

        // Tab / Shift+Tab for navigation
        if (matchesKey(data, Key.tab)) {
            if (this.currentIndex < this.questions.length - 1) {
                this.navigateTo(this.currentIndex + 1);
                this.tui.requestRender();
            }
            return;
        }
        if (matchesKey(data, Key.shift("tab"))) {
            if (this.currentIndex > 0) {
                this.navigateTo(this.currentIndex - 1);
                this.tui.requestRender();
            }
            return;
        }

        // Arrow up/down navigate questions while the editor is empty
        // (otherwise the editor moves its own cursor).
        const editorEmpty = this.editor.getText() === "";
        if (editorEmpty && matchesKey(data, Key.up) && this.currentIndex > 0) {
            this.navigateTo(this.currentIndex - 1);
            this.tui.requestRender();
            return;
        }
        if (
            editorEmpty &&
            matchesKey(data, Key.down) &&
            this.currentIndex < this.questions.length - 1
        ) {
            this.navigateTo(this.currentIndex + 1);
            this.tui.requestRender();
            return;
        }

        // Enter advances to the next question (confirmation on the last one);
        // Shift+Enter is a newline, handled by the editor.
        if (
            matchesKey(data, Key.enter) &&
            !matchesKey(data, Key.shift("enter"))
        ) {
            this.saveCurrentAnswer();
            if (this.currentIndex < this.questions.length - 1) {
                this.navigateTo(this.currentIndex + 1);
            } else {
                // On last question - show confirmation
                this.showingConfirmation = true;
            }
            this.invalidate();
            this.tui.requestRender();
            return;
        }

        // Pass to editor
        this.editor.handleInput(data);
        this.invalidate();
        this.tui.requestRender();
    }

    render(width: number): string[] {
        if (this.cachedLines && this.cachedWidth === width) {
            return this.cachedLines;
        }

        const lines: string[] = [];
        const boxWidth = Math.min(width - 4, 120); // Allow wider box
        const contentWidth = boxWidth - 4; // 2 chars padding on each side

        // Helper to create a box line
        const boxLine = (content: string, leftPad: number = 2): string => {
            const paddedContent = " ".repeat(leftPad) + content;
            const contentLen = visibleWidth(paddedContent);
            const rightPad = Math.max(0, boxWidth - contentLen - 2);
            return (
                this.dim("│") +
                paddedContent +
                " ".repeat(rightPad) +
                this.dim("│")
            );
        };

        const emptyBoxLine = (): string => {
            return this.dim("│") + " ".repeat(boxWidth - 2) + this.dim("│");
        };

        const padToWidth = (line: string): string => {
            const len = visibleWidth(line);
            return line + " ".repeat(Math.max(0, width - len));
        };

        // Full-width box border; dimmed as one piece so the escapes do not
        // interrupt the horizontal run.
        const rule = (left: string, right: string): string =>
            padToWidth(this.dim(left + "─".repeat(boxWidth - 2) + right));

        // Title
        lines.push(rule("╭", "╮"));
        const title = `${this.bold(this.cyan("Questions"))} ${this.dim(`(${this.currentIndex + 1}/${this.questions.length})`)}`;
        lines.push(padToWidth(boxLine(title)));
        lines.push(rule("├", "┤"));

        // Progress indicator: one dot per question (current, answered, open)
        const progress = this.questions
            .map((_, i) => {
                if (i === this.currentIndex) return this.cyan("●");
                if (this.answers[i].trim()) return this.green("●");
                return this.dim("○");
            })
            .join(" ");
        lines.push(padToWidth(boxLine(progress)));
        lines.push(padToWidth(emptyBoxLine()));

        // Current question
        const q = this.questions[this.currentIndex];
        const questionText = `${this.bold("Q:")} ${q.question}`;
        const wrappedQuestion = wrapTextWithAnsi(questionText, contentWidth);
        for (const line of wrappedQuestion) {
            lines.push(padToWidth(boxLine(line)));
        }

        // Context if present
        if (q.context) {
            lines.push(padToWidth(emptyBoxLine()));
            const contextText = this.gray(`> ${q.context}`);
            const wrappedContext = wrapTextWithAnsi(
                contextText,
                contentWidth - 2,
            );
            for (const line of wrappedContext) {
                lines.push(padToWidth(boxLine(line)));
            }
        }

        lines.push(padToWidth(emptyBoxLine()));

        // Render the editor component (multi-line input) with padding
        // Skip the first and last lines (editor's own border lines)
        const answerPrefix = this.bold("A: ");
        const editorWidth = contentWidth - 4 - 3; // Extra padding + space for "A: "
        const editorLines = this.editor.render(editorWidth);
        for (let i = 1; i < editorLines.length - 1; i++) {
            if (i === 1) {
                // First content line gets the "A: " prefix
                lines.push(padToWidth(boxLine(answerPrefix + editorLines[i])));
            } else {
                // Subsequent lines get padding to align with the first line
                lines.push(padToWidth(boxLine("   " + editorLines[i])));
            }
        }

        lines.push(padToWidth(emptyBoxLine()));

        // Footer: confirmation prompt or the key controls
        lines.push(rule("├", "┤"));
        if (this.showingConfirmation) {
            const confirmMsg = `${this.yellow("Submit all answers?")} ${this.dim("(Enter/y to confirm, Esc/n to cancel)")}`;
            lines.push(
                padToWidth(boxLine(truncateToWidth(confirmMsg, contentWidth))),
            );
        } else {
            const controls = this.pendingEscape
                ? `${this.yellow("Press Esc again to cancel")} ${this.dim("· any other key to continue")}`
                : `${this.dim("Tab/Enter")} next · ${this.dim("Shift+Tab")} prev · ${this.dim("Shift+Enter")} newline · ${this.dim("Ctrl+E")} editor · ${this.dim("Esc×2")} cancel`;
            lines.push(
                padToWidth(boxLine(truncateToWidth(controls, contentWidth))),
            );
        }
        lines.push(rule("╰", "╯"));

        this.cachedWidth = width;
        this.cachedLines = lines;
        return lines;
    }
}

export default function (pi: ExtensionAPI) {
    const answerHandler = async (ctx: ExtensionContext) => {
        if (!ctx.hasUI) {
            ctx.ui.notify("answer requires interactive mode", "error");
            return;
        }

        // Resolve the worker model from modes.json (project, then global)
        const resolved = resolveWorkerModel(ctx.cwd, ctx.modelRegistry);
        if (!resolved.ok) {
            ctx.ui.notify(resolved.error, "error");
            return;
        }
        const model = resolved.model;
        const workerSpec = resolved.spec;
        const sessionId = ctx.sessionManager.getSessionId?.();

        // Find the last assistant message on the current branch
        const branch = ctx.sessionManager.getBranch();
        let lastAssistantText: string | undefined;

        for (let i = branch.length - 1; i >= 0; i--) {
            const entry = branch[i];
            if (entry.type !== "message") continue;
            const msg = entry.message;
            if (msg.role !== "assistant") continue;
            if (msg.stopReason !== "stop") {
                ctx.ui.notify(
                    `Last assistant message incomplete (${msg.stopReason})`,
                    "error",
                );
                return;
            }
            // A message counts as long as it carries a text block.
            if (msg.content.some((c) => c.type === "text")) {
                lastAssistantText = extractText(msg);
                break;
            }
        }

        if (!lastAssistantText) {
            ctx.ui.notify("No assistant messages found", "error");
            return;
        }

        // Run extraction with loader UI
        // A worker failure used to resolve the same null an Esc produces, so the
        // caller could not tell them apart and reported "Cancelled" right below
        // the extraction error. The failure rides out through done: once the
        // component mounts, nothing else can settle this promise.
        const extractionResult = await ctx.ui.custom<
            ExtractionResult | { error: string } | null
        >(
            (tui, theme, _kb, done) => {
                const loader = new BorderedLoader(
                    tui,
                    theme,
                    `Extracting questions...`,
                );
                loader.onAbort = () => done(null);

                const doExtract = async () => {
                    const userMessage: UserMessage = {
                        role: "user",
                        content: [{ type: "text", text: lastAssistantText! }],
                        timestamp: Date.now(),
                    };

                    // One-shot worker call through the shared helper
                    // (mechanism notes live on workerComplete in lib/worker.ts).
                    const response = await workerComplete(
                        model,
                        ctx.modelRegistry,
                        sessionId,
                        {
                            systemPrompt: SYSTEM_PROMPT,
                            messages: [userMessage],
                        },
                        {
                            signal: loader.signal,
                            reasoningEffort: workerSpec.thinkingLevel,
                        },
                    );

                    if (response.stopReason === "aborted") {
                        return null;
                    }

                    const text = extractText(response);
                    const result = parseExtractionResult(text);
                    if (!result) {
                        throw new Error(
                            `Bad response (stopReason=${response.stopReason}, err=${response.errorMessage ?? "-"}): ${text.slice(0, 200)}`,
                        );
                    }
                    return result;
                };

                doExtract()
                    .then(done)
                    .catch((err) =>
                        done({ error: err instanceof Error ? err.message : String(err) }),
                    );

                return loader;
            },
        );

        if (extractionResult === null) {
            ctx.ui.notify("Cancelled", "info");
            return;
        }

        if ("error" in extractionResult) {
            ctx.ui.notify(`Extraction failed: ${extractionResult.error}`, "error");
            return;
        }

        if (extractionResult.questions.length === 0) {
            ctx.ui.notify("No questions found in the last message", "info");
            return;
        }

        // Show the Q&A component
        const answersResult = await ctx.ui.custom<QnAResult>(
            (tui, _theme, _kb, done) => {
                return new QnAComponent(extractionResult.questions, tui, done);
            },
        );

        if (answersResult === null) {
            ctx.ui.notify("Cancelled", "info");
            return;
        }

        let finalAnswers: string;
        if (answersResult.kind === "editor") {
            // Open the full editor prefilled with all Q/A scaffold
            const edited = await ctx.ui.editor(
                "Answer questions",
                answersResult.text,
            );
            if (edited === undefined) {
                ctx.ui.notify("Cancelled", "info");
                return;
            }
            finalAnswers = edited;
        } else {
            finalAnswers = answersResult.text;
        }

        // Send the answers directly as a message and trigger a turn
        pi.sendMessage(
            {
                customType: "answers",
                content:
                    "I answered your questions in the following way:\n\n" +
                    finalAnswers,
                display: true,
            },
            { triggerTurn: true },
        );
    };

    pi.registerCommand("answer", {
        description:
            "Extract questions from last assistant message into interactive Q&A",
        handler: (_args, ctx) => answerHandler(ctx),
    });

    pi.registerShortcut("ctrl+.", {
        description: "Extract and answer questions",
        handler: answerHandler,
    });
}
