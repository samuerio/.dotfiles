import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadTool,
	createWriteTool,
	createAgentSession,
	createExtensionRuntime,
	DefaultResourceLoader,
	getAgentDir,
	getMarkdownTheme,
	SessionManager,
	SettingsManager,
	shouldCompact,
	type AgentSession,
	type AgentSessionEvent,
	type ContextEditEntryDraft,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type InputEventResult,
	type InlineExtension,
	type ResourceLoader,
	type SessionEntry,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { type AssistantMessage, type Message, type ThinkingLevel as AiThinkingLevel } from "@earendil-works/pi-ai";
import {
	Container,
	CURSOR_MARKER,
	Editor,
	Key,
	Markdown,
	matchesKey,
	renderFakeCursor,
	truncateToWidth,
	visibleWidth,
	type Focusable,
	type KeybindingsManager,
	type OverlayHandle,
	type TuiMouseEvent,
	type Component,
	type TUI,
	ScrollView,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	TRANSCRIPT_TEXT_LIMIT,
	renderTranscriptTool,
	stripUnsafeTerminalText,
	type Detail,
} from "./lib/transcript-tool.ts";

const BTW_ENTRY_TYPE = "btw-thread-entry";
const BTW_RESET_TYPE = "btw-thread-reset";

const BTW_SUMMARY_PROMPT =
	"Summarize this side conversation for handoff into the main conversation. Keep key decisions, findings, risks, and next actions. Output only the summary.";

const BTW_DENY_TEXT = "BTW side questions cannot use tools. Answer directly from the conversation context.";

/** Defense in depth: the guard's tool_call handler blocks and terminates first;
 * if a custom tool still reached execution, it fails closed with the denial. */
const denySideToolExecute: ToolDefinition["execute"] = async () => ({
	content: [{ type: "text", text: BTW_DENY_TEXT }],
	details: {},
	isError: true,
});

/** Claude Code's verbatim side-question reminder (src/utils/sideQuestion.ts,
 * runSideQuestion): the tail message is the only place the no-tools contract
 * is declared, since the system prompt stays byte-identical to the parent's
 * (prompt-cache prefix). Kept upstream-verbatim on purpose. */
const BTW_SIDE_REMINDER = `<system-reminder>This is a side question from the user. You must answer this question directly in a single response.

IMPORTANT CONTEXT:
- You are a separate, lightweight agent spawned to answer this one question
- The main agent is NOT interrupted - it continues working independently in the background
- You share the conversation context but are a completely separate instance
- Do NOT reference being interrupted or what you were "previously doing" - that framing is incorrect

CRITICAL CONSTRAINTS:
- You have NO tools available - you cannot read files, run commands, search, or take any actions
- This is a one-off response - there will be no follow-up turns
- You can ONLY provide information based on what you already know from the conversation context
- NEVER say things like "Let me try...", "I'll now...", "Let me check...", or promise to take any action
- If you don't know the answer, say so - do not offer to look it up or investigate

Simply answer the question with the information you have.</system-reminder>`;

function wrapSideQuestion(question: string): string {
	return `${BTW_SIDE_REMINDER}\n\n${question}`;
}

/** Stand-in answer when the model returned no text at all. A blocked tool attempt
 * (the guard denies every tool) reads differently from an empty response. */
function emptyAnswerPlaceholder(hadToolCalls: boolean): string {
	if (hadToolCalls) {
		return "(The model tried to call tools instead of answering directly. Try rephrasing, or ask in the main conversation.)";
	}
	return "(No text response)";
}

type SessionThinkingLevel = "off" | AiThinkingLevel;

/** Theme token/attribute helpers, as handed to every BTW renderer. */
type BtwTheme = ExtensionContext["ui"]["theme"];

type BtwDetails = {
	question: string;
	answer: string;
	timestamp: number;
	provider: string;
	model: string;
	thinkingLevel: SessionThinkingLevel;
	usage?: AssistantMessage["usage"];
};

type BtwResetDetails = {
	timestamp: number;
};

type OverlayRuntime = {
	handle?: OverlayHandle;
	refresh?: () => void;
	close?: () => void;
	finish?: () => void;
	setDraft?: (value: string) => void;
	addToHistory?: (value: string) => void;
	closed?: boolean;
};

type SideSessionRuntime = {
	session: AgentSession;
	unsubscribe: () => void;
	/** Main content leaf (non-custom branch tail) the side session's main context covers. */
	contentLeafId: string | null;
};

/** Minimal structural match for pi-tui's unexported dispatch result: the
 * override contract requires a child target; a self-target keeps the wheel
 * result out of pi's delegated-child bookkeeping. */
type OverlayWheelResult = {
	handled: true;
	render: boolean;
	target: {
		component: Component;
		originX: number;
		originY: number;
		width: number;
		height: number;
	};
};

type ToolCallInfo = {
	toolCallId: string;
	toolName: string;
	/** Raw tool-call arguments, as passed to the native tool renderers. */
	args: unknown;
	/** Raw tool result captured at tool_execution_end; undefined while running. */
	result?: unknown;
	isError: boolean;
	status: "running" | "done" | "error";
};

/** Minimal loader for the one-shot summarizer: no discovery, no extensions, a
 * neutral system prompt. Cache identity is irrelevant for this call. */
function createSummaryResourceLoader(): ResourceLoader {
	const extensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
	return {
		getExtensions: () => extensionsResult,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => "",
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [BTW_SUMMARY_PROMPT],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

/** Join text blocks from both trusted LLM responses and untrusted event payloads. */
function joinTextParts(parts: unknown): string {
	if (!Array.isArray(parts)) return "";
	return parts
		.filter((part): part is { type: "text"; text: string } => {
			return (
				!!part &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string"
			);
		})
		.map((part) => part.text)
		.join("\n")
		.trim();
}

/** Message of a thrown value, for status rows and notifications. */
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Side-session message events carry an AgentMessage union: the agent loop emits
 * message_start/message_end for user messages and tool results too, so nothing
 * downstream may assume an assistant frame. Narrow once, here.
 */
function asAssistantMessage(message: unknown): AssistantMessage | null {
	if (!message || typeof message !== "object") return null;
	return (message as { role?: unknown }).role === "assistant" ? (message as AssistantMessage) : null;
}

function getLastAssistantMessage(session: AgentSession): AssistantMessage | null {
	const message = session.state.messages.findLast((entry) => entry.role === "assistant");
	return message ? (message as AssistantMessage) : null;
}

// ---------------------------------------------------------------------------
// Rendering core: thread-item rendering forked from
// subagent-manager/src/ui/live-agent-view.ts (upstream commit 0f0349a), kept
// inline because only btw renders Q&A turns. Tool boxes are shared with the
// session preview through lib/transcript-tool.ts.
// ---------------------------------------------------------------------------

/** Detail levels in Ctrl+O cycle order: full → preview → compact. */
const DETAIL_CYCLE: Detail[] = ["full", "preview", "compact"];
const BTW_PREVIEW_ROWS = 3;

let transcriptDetail: Detail = "preview";

/** Ctrl+O cycle: full → preview → compact → full. Tool and thread-item renders
 * both key off the detail level, so a cycle invalidates both caches. */
function cycleTranscriptDetail(): void {
	transcriptDetail = DETAIL_CYCLE[(DETAIL_CYCLE.indexOf(transcriptDetail) + 1) % DETAIL_CYCLE.length];
	transcriptCache = new WeakMap<BtwDetails, ThreadItemCacheEntry>();
	pendingToolCache.clear();
}

/** Fully cover the overlay slot; only trusted renderers emit terminal sequences. */
function fillViewport(lines: string[], width: number, height: number): string[] {
	width = Math.max(0, Math.floor(width));
	height = Math.max(1, Math.floor(height));
	const result = lines.slice(0, height).map((line) => {
		const clipped = truncateToWidth(line, width, "", true);
		return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
	});
	while (result.length < height) result.push(" ".repeat(width));
	return result;
}

/** Side padding keeps the chrome rows (header, hint, status, input) off the hard
 * terminal edge; body rows are inset by indentBody instead, so that a user
 * message band can still bleed. fillViewport clips and right-pads the rest. */
function pad2(lines: string[]): string[] {
	return lines.map((line) => (line ? ` ${line} ` : " "));
}

/** Body rows other than the question band: the band bleeds to both terminal
 * edges the way pi's main transcript renders a user message, so every other body
 * row keeps the overlay's one-column side padding by prefixing a single space. */
function indentBody(lines: string[]): string[] {
	return lines.map((line) => ` ${line}`);
}

/** ANSI-aware wrapping for plain text (flush-left, no padding per BTW spec). */
function wrapPlain(value: string, width: number): string[] {
	const safe = stripUnsafeTerminalText(value);
	const bounded = safe.slice(0, TRANSCRIPT_TEXT_LIMIT);
	return bounded.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width)));
}

/**
 * Sanitized tools snapshot for a finished turn; aborted calls freeze as errored.
 * Every entry is copied: thread-item caches key on snapshot identity, so a frozen
 * snapshot must never share mutable state with the live pending array.
 */
function snapshotToolCalls(calls: ToolCallInfo[]): ToolCallInfo[] {
	return calls.map((tool) => {
		return tool.status === "running" ? { ...tool, isError: true, status: "error" as const } : { ...tool };
	});
}

/** Same themed markdown (incl. code highlighting) as pi's main transcript. */
function markdownToLines(value: string, width: number, theme: BtwTheme, thinking = false): string[] {
	if (!value) return [];
	const safe = stripUnsafeTerminalText(value);
	try {
		const md = new Markdown(
			safe,
			0,
			0,
			mdTheme,
			thinking ? { color: (v) => theme.fg("thinkingText", v), italic: true } : undefined,
		);
		return md.render(Math.max(1, width));
	} catch {
		return wrapPlain(safe, width);
	}
}

/**
 * A question as pi's main transcript renders a user message: markdown body on a
 * `userMessageBg` band with `userMessageText`, one tinted padding row above and
 * below. Reusing the same Markdown call keeps the block identical, including
 * wrapping and the full-width background; themes whose tokens resolve to ""
 * (system) degrade to plain padded text. Rendered at the body width, so the
 * overlay's side padding leaves a one-column gutter around the band.
 */
function questionToLines(value: string, width: number, theme: BtwTheme): string[] {
	const safe = stripUnsafeTerminalText(value).slice(0, TRANSCRIPT_TEXT_LIMIT);
	if (!safe.trim()) return [];
	try {
		const md = new Markdown(
			safe,
			1,
			1,
			mdTheme,
			{
				color: (v) => theme.fg("userMessageText", v),
				bgColor: (v) => theme.bg("userMessageBg", v),
			},
			{ preserveOrderedListMarkers: true, preserveBackslashEscapes: true },
		);
		return md.render(Math.max(1, width));
	} catch {
		return wrapPlain(safe, width);
	}
}

type ThreadItemCacheEntry = {
	width: number;
	tools: ToolCallInfo[];
	lines: string[];
};
/** Stable identity for thread items with no tool calls (cache key). */
const NO_TOOLS: ToolCallInfo[] = [];
let transcriptCache = new WeakMap<BtwDetails, ThreadItemCacheEntry>();

/**
 * One Q&A turn as rhythm rows: the question's tinted band bleeding to both
 * edges, then a blank row, this turn's tool boxes and markdown answer inset by
 * one column on each side, then a blank row. No role labels: the band is the
 * only full-width row, so everything else reads as the assistant's, exactly like
 * pi's main transcript.
 */
function renderThreadItem(item: BtwDetails, theme: BtwTheme, width: number, tools: ToolCallInfo[]): string[] {
	const cached = transcriptCache.get(item);
	if (cached && cached.width === width && cached.tools === tools) {
		return cached.lines;
	}
	const contentWidth = Math.max(1, width - 2);
	// Agent-manager semantics: detail cycles affect only thinking and tool boxes;
	// question/answer text renders full at every level. Tool snapshots are
	// immutable, so identity is a sufficient key; cycleTranscriptDetail() drops
	// this cache when the detail level changes.
	const lines: string[] = [
		...questionToLines(item.question, width, theme),
		...indentBody([
			"",
			...renderToolInfos(tools, contentWidth),
			...markdownToLines(item.answer, contentWidth, theme),
			"",
		]),
	];
	transcriptCache.set(item, { width, tools, lines });
	return lines;
}

/**
 * Collapse a rendered answer/thinking block to three rendered rows. Works on
 * rendered output (not source) so markdown structure stays intact per row.
 */
function collapseRendered(lines: string[], theme: BtwTheme): string[] {
	if (lines.length <= BTW_PREVIEW_ROWS) return lines;
	return [...lines.slice(0, BTW_PREVIEW_ROWS), theme.fg("dim", "...")];
}

/**
 * Rendered tool boxes cached by toolCallId, serving both the in-flight turn and
 * finished history turns. Invalidated at turn boundaries and on detail cycles.
 */
type PendingToolCacheEntry = {
	args: unknown;
	result: unknown;
	isError: boolean;
	running: boolean;
	width: number;
	detail: Detail;
	lines: string[];
};

/**
 * Native tool boxes for one turn's recorded calls (in flight or finished). Pairs
 * by toolCallId (see the session subscriber); renders via pi's own
 * ToolExecutionComponent wrappers so tools look exactly like pi's main
 * transcript tools.
 */
function renderToolInfos(toolCalls: ToolCallInfo[], width: number): string[] {
	if (toolCalls.length === 0) {
		return [];
	}
	const lines: string[] = [];
	for (const tc of toolCalls) {
		const running = tc.status === "running";
		const cached = pendingToolCache.get(tc.toolCallId);
		if (
			cached &&
			cached.width === width &&
			cached.detail === transcriptDetail &&
			cached.args === tc.args &&
			cached.result === tc.result &&
			cached.isError === tc.isError &&
			cached.running === running
		) {
			lines.push(...cached.lines);
			continue;
		}
		const rendered = renderTranscriptTool(
			tc.toolName,
			tc.toolCallId,
			tc.args,
			tc.result,
			tc.isError,
			running,
			transcriptDetail,
			width,
			process.cwd(),
		);
		lines.push(...rendered);
		pendingToolCache.set(tc.toolCallId, {
			args: tc.args,
			result: tc.result,
			isError: tc.isError,
			running,
			width,
			detail: transcriptDetail,
			lines: rendered,
		});
	}
	// No per-paint eviction: each thread item renders its own tool boxes, so a
	// sweep here would discard boxes another item just cached on the same paint.
	// resetPendingTurn() and cycleTranscriptDetail() own the invalidation.
	return lines;
}

// Pending turn state shared by the renderers above and the extension runtime
// below; resetPendingTurn() drops the pending* fields when a turn or thread
// completes (per-turn tool history deliberately outlives the turn that filled it).
let thread: BtwDetails[] = [];
let pendingQuestion: string | null = null;
let pendingAnswer = "";
let pendingError: string | null = null;
let pendingAssistant: AssistantMessage | null = null;
let pendingToolCalls: ToolCallInfo[] = [];
/** Tool boxes of the turn that threw; rendered above the error for diagnosis. */
let failedTools: ToolCallInfo[] = [];
/** Tool boxes stay bound to the thread item they belong to for the whole session
 * (WeakMap: dropped with the item itself on thread reset/reload). Transient UI
 * state; never persisted to BtwDetails. */
const threadTools = new WeakMap<BtwDetails, ToolCallInfo[]>();
const pendingToolCache = new Map<string, PendingToolCacheEntry>();
const mdTheme = getMarkdownTheme();

/** One in-flight side turn. Cancelling only flips the flag; settleRun awaits the
 * tail so a stale run can never write into the next turn's state. */
type SideRun = { cancelled: boolean; done: Promise<void> };

/** Module scope, like the pending state above: after ctx.reload() a run started
 * by a previous module instance must still be recognisable and cancellable. */
let activeRun: SideRun | null = null;

/** Synchronously invalidate the in-flight turn; returns the token for settling. */
function cancelActiveRun(): SideRun | null {
	const run = activeRun;
	if (!run) {
		return null;
	}
	run.cancelled = true;
	return run;
}

/** Wait for an invalidated turn's async tail (catch/finally) to finish without
 * touching an activeRun that a newer turn may already own. */
async function settleRun(run: SideRun | null): Promise<void> {
	if (!run) {
		return;
	}
	try {
		await run.done;
	} catch {
		// executeTurn owns error reporting; the tail only needs to be awaited.
	}
	if (activeRun === run) {
		activeRun = null;
	}
}

/** Drop the in-flight turn: question, stream, error, thinking and tool state. */
function resetPendingTurn(): void {
	pendingQuestion = null;
	pendingAnswer = "";
	pendingError = null;
	pendingAssistant = null;
	pendingToolCalls = [];
	failedTools = [];
	pendingToolCache.clear();
}

/**
 * Replays the BTW Q&A history as seed messages. Main-conversation context comes
 * from the session manager itself; the BTW entries are custom entries, which the
 * session projection skips, so they have to be appended explicitly.
 */
function buildThreadSeedMessages(ctx: ExtensionContext, thread: BtwDetails[]): Message[] {
	const seed: Message[] = [];
	for (const item of thread) {
		// Wrapped like the live turns were, so a recreated side session replays
		// the same request bytes its earlier turns actually sent.
		seed.push(
			{
				role: "user",
				content: [{ type: "text", text: wrapSideQuestion(item.question) }],
				timestamp: item.timestamp,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: item.answer }],
				provider: item.provider,
				model: item.model,
				api: ctx.model?.api ?? "openai-responses",
				usage:
					item.usage ??
					{
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				stopReason: "stop",
				timestamp: item.timestamp,
			},
		);
	}
	return seed;
}

function formatThread(thread: BtwDetails[]): string {
	return thread
		.map((item) => `User: ${item.question.trim()}\nAssistant: ${item.answer.trim()}`)
		.join("\n\n---\n\n");
}

// --- Summarizing feedback: editor-adjacent widget (pi's own status zone) ---

/** Braille spinner frames, mirroring pi's working-indicator examples. */
const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SUMMARIZING_TEXT = " Summarizing BTW thread...";

/** Animated "summarizing" row for the widget slot above the editor. The frame
 * timer is owned here; pi calls dispose() when the widget is replaced or
 * cleared, so a missed hide cannot leak the interval. */
class SummarizingWidget implements Component {
	private frame = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	constructor(
		private readonly tui: TUI,
		private readonly theme: BtwTheme,
	) {
		this.timer = setInterval(() => {
			this.frame = (this.frame + 1) % BRAILLE_FRAMES.length;
			this.tui.requestRender();
		}, 120);
	}
	render(_width: number): string[] {
		return [`${this.theme.fg("accent", BRAILLE_FRAMES[this.frame])}${this.theme.fg("dim", SUMMARIZING_TEXT)}`];
	}
	invalidate(): void {}
	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}
/** Show the summarizing feedback above the editor (the zone pi itself uses for
 * Working.../Compacting... rows; rendered even while the main agent is idle).
 * Animated in the TUI; a static line elsewhere, since RPC forwards string-array
 * widgets only and ignores component factories. */
function showSummarizing(ctx: ExtensionContext | ExtensionCommandContext): void {
	if (!ctx.hasUI) return;
	if (ctx.mode === "tui") {
		ctx.ui.setWidget("btw-summary", (tui, theme) => new SummarizingWidget(tui, theme));
	} else {
		ctx.ui.setWidget("btw-summary", [`⠋${SUMMARIZING_TEXT}`]);
	}
}
/** Clear the summarizing row; disposes the widget's animation timer. */
function hideSummarizing(ctx: ExtensionContext | ExtensionCommandContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setWidget("btw-summary", undefined);
}

function notify(
	ctx: ExtensionContext | ExtensionCommandContext,
	message: string,
	level: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	}
}

/** Status-row tone: idle is muted, a failure is an error, anything in flight warns. */
function statusColor(status: string): "dim" | "error" | "warning" {
	if (status.startsWith("Ready") || status.includes("cancelled")) return "dim";
	if (status.includes("failed")) return "error";
	return "warning";
}

/** Composer rows the overlay is willing to spend: past this the question scrolls
 * inside the composer instead of eating the transcript. */
const COMPOSER_MAX_ROWS = 5;
/** The editor pins its own window to max(5, floor(terminalRows * 0.3)) and offers
 * no option for it, so the overlay hands it a stand-in TUI: at one row that floor
 * is all it can get, which keeps the composer off the real terminal height. */
const COMPOSER_STANDIN_ROWS = 1;
const COMPOSER_PLACEHOLDER = "Type a side question…";
/** Prompts kept for Up/Down recall, newest first. */
const BTW_HISTORY_LIMIT = 50;

class BtwOverlay extends Container implements Focusable {
	private readonly input: Editor;
	private readonly tui: TUI;
	private readonly theme: BtwTheme;
	private readonly keybindings: KeybindingsManager;
	private readonly getTranscript: (width: number, theme: BtwTheme) => string[];
	private readonly getStatus: () => string;
	private readonly onSubmitCallback: (value: string) => void;
	private readonly onDismissCallback: () => void;
	private _focused = false;
	/** pi's ctrl+c is a 500ms double press: clear first, exit on the repeat. */
	private lastClearAt = 0;
	private readonly scroll: ScrollView;
	private content: string[] = [];

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		tui: TUI,
		theme: BtwTheme,
		keybindings: KeybindingsManager,
		getTranscript: (width: number, theme: BtwTheme) => string[],
		getStatus: () => string,
		onSubmit: (value: string) => void,
		onDismiss: () => void,
	) {
		super();
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.getTranscript = getTranscript;
		this.getStatus = getStatus;
		this.onSubmitCallback = onSubmit;
		this.onDismissCallback = onDismiss;

		// The editor sizes its scroll window from the terminal height and takes no
		// option for it, so it gets a stand-in TUI that pins the window to
		// COMPOSER_MAX_ROWS no matter how tall the real terminal is.
		this.input = new Editor(
			{
				terminal: { rows: COMPOSER_STANDIN_ROWS, cols: 80 },
				requestRender: () => this.tui.requestRender(),
			} as unknown as TUI,
			{
				// renderComposer() strips both border rows, so this colour never
				// reaches the screen; the editor theme type still requires it.
				borderColor: (text: string) => this.theme.fg("dim", text),
				selectList: {
					selectedPrefix: (text: string) => this.theme.fg("accent", text),
					selectedText: (text: string) => this.theme.bold(text),
					description: (text: string) => this.theme.fg("dim", text),
					scrollInfo: (text: string) => this.theme.fg("dim", text),
					noMatch: (text: string) => this.theme.fg("dim", text),
				},
			},
			{ paddingX: 0, autocompleteMaxVisible: 0 },
		);
		this.scroll = new ScrollView(
			{ render: () => this.content, invalidate() {} },
			{ follow: "end", overscroll: "contain", scrollbar: "hidden" },
		);
		this.input.onSubmit = (value) => {
			// A new question pins the view back to the latest messages.
			this.scroll.scrollToEnd();
			this.onSubmitCallback(value);
		};
		// The editor has no escape callback (pi adds one on its own subclass); the
		// overlay consumes esc/ctrl+c in handleInput before the editor sees it.
	}

	/** Half the visible body, at least one row: the PageUp/PageDown step. */
	private halfPage(): number {
		return Math.max(1, Math.floor(this.scroll.viewportHeight / 2));
	}

	handleInput(data: string): void {
		// ctrl+c mirrors pi's app.clear: clear the draft, and only leave on a second
		// press inside the window. Esc stays the one-key exit.
		if (this.keybindings.matches(data, "app.clear")) {
			const now = Date.now();
			if (now - this.lastClearAt < 500) {
				this.onDismissCallback();
				return;
			}
			this.setDraft("");
			this.lastClearAt = now;
			return;
		}
		if (matchesKey(data, Key.escape)) {
			this.onDismissCallback();
			return;
		}

		if (matchesKey(data, Key.pageUp)) {
			this.scroll.scrollBy(-this.halfPage());
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			this.scroll.scrollBy(this.halfPage());
			// Paged back to the bottom: explicitly restore follow-end.
			if (this.scroll.scrollTop >= Math.max(0, this.content.length - this.scroll.viewportHeight)) {
				this.scroll.scrollToEnd();
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.ctrl("o"))) {
			cycleTranscriptDetail();
			this.tui.requestRender();
			return;
		}
		this.input.handleInput(data);
	}

	/** Fullscreen wheel events scroll the transcript, even while composing. */
	override handleMouse(event: TuiMouseEvent): OverlayWheelResult | undefined {
		if (event.type !== "wheel") return undefined;
		const delta = Math.trunc(event.wheelDelta ?? 0);
		if (!Number.isFinite(delta) || delta === 0) return undefined;
		this.scroll.scrollBy(delta);
		// The override must structurally match pi-tui's unexported dispatch
		// result, which requires a child target; a self-target keeps the wheel
		// result out of pi's delegated-child bookkeeping (harmless today, and
		// the only shape the type system allows).
		return {
			handled: true,
			render: true,
			target: { component: this, originX: 0, originY: 0, width: 0, height: 0 },
		};
	}

	setDraft(value: string): void {
		// setText() leaves the cursor at column 0; re-inserting puts it after the
		// restored draft, which is where the user stopped typing.
		this.input.setText("");
		if (value) {
			this.input.insertTextAtCursor(value);
		}
		this.tui.requestRender();
	}

	getDraft(): string {
		return this.input.getText();
	}

	/** Up/Down recall lives in the editor, which is rebuilt on every open. */
	addToHistory(value: string): void {
		this.input.addToHistory(value);
	}

	/**
	 * Composer rows: a dim `> ` gutter on the first row and aligned continuation
	 * rows after it. The editor brackets its text with two border rows and pads
	 * every row to the width it was given, so the gutter is carved out of
	 * `columns` rather than added on top, and the overlay draws its own chrome
	 * instead of those borders.
	 */
	private renderComposer(columns: number, budget: number): string[] {
		const gutterWidth = 2;
		const bodyWidth = Math.max(1, columns - gutterWidth);
		const prompt = this.theme.fg("dim", "> ");
		const continuation = " ".repeat(gutterWidth);
		const text = this.input.getText();
		let rows: string[];
		if (!text) {
			// pi draws the cursor two ways: the hardware cursor at CURSOR_MARKER, or a
			// reverse-video cell around the grapheme that follows it. The editor
			// decorates its own rows; this row is ours, so it needs both, or terminals
			// on the default fake-cursor path show no cursor at all.
			const label = truncateToWidth(COMPOSER_PLACEHOLDER, bodyWidth, "…");
			const head = [...label][0] ?? " ";
			const rest = label.slice(head.length);
			const marker = this.focused ? CURSOR_MARKER : "";
			const cursorChar = this.focused ? renderFakeCursor(head) : head;
			rows = [prompt + this.theme.fg("dim", marker + cursorChar + rest)];
		} else {
			// render() = [top border, ...text rows, bottom border]: only the middle
			// survives, and the tail is kept when the row budget is smaller than the
			// editor's own window.
			rows = this.input
				.render(bodyWidth)
				.slice(1, -1)
				.map((row, index) => (index === 0 ? prompt : continuation) + row);
		}
		const maxRows = Math.max(1, Math.min(COMPOSER_MAX_ROWS, Math.floor(budget)));
		return rows.length > maxRows ? rows.slice(rows.length - maxRows) : rows;
	}

	override render(width: number): string[] {
		// Fullscreen cover: pi composites exactly these rows over the main
		// transcript, so the component owns the height via its line count.
		const height = Math.max(1, this.tui.terminal.rows);
		// pad2 owns the left- and right-most columns of the chrome rows, so chrome
		// renders at width-2; a wider row would lose its last cell when
		// fillViewport clips. Body rows are already final: the transcript renders at
		// the full width and insets its own non-band rows (indentBody), which is
		// what lets a user message band bleed to both terminal edges.
		const columns = Math.max(1, width - 2);

		this.content = this.getTranscript(width, this.theme);

		const status = this.getStatus();
		const header = this.theme.bold(this.theme.fg("accent", "BTW side chat"));
		const followState = this.scroll.isFollowingEnd ? "following" : "scrolled";
		const hint = `Enter submit · shift+enter newline · Esc close · ctrl+c clear · pgup/pgdn page · ctrl+o view: ${transcriptDetail} · ${followState}`;
		// Budgeted to columns: an overflowing hint would clip into the right pad
		// column inside fillViewport and end flush against the terminal edge.
		const hintLine = this.theme.fg("dim", truncateToWidth(hint, columns, "…"));
		// Status text is never trusted (provider errors flow through it): one
		// sanitized row so a newline cannot evict hint/composer from the frame.
		const statusLine = this.theme.fg(statusColor(status), wrapPlain(status, columns)[0] ?? "");

		// Under four rows there is no body: the composer survives, then the header,
		// then the hint.
		if (height === 1) return fillViewport(pad2(this.renderComposer(columns, 1)), width, height);
		if (height === 2) return fillViewport(pad2([header, ...this.renderComposer(columns, 1)]), width, height);
		if (height === 3) {
			return fillViewport(pad2([header, hintLine, ...this.renderComposer(columns, 1)]), width, height);
		}

		// Full layout spends header, [breathing], body, [breathing], status, hint and
		// the composer; 4-7-row terminals drop the breathing rows so the body keeps
		// at least one row.
		const breathing = height >= 8;
		const fixed = 3 + (breathing ? 2 : 0);
		// The composer grows as the question wraps; the body gives up exactly those
		// rows and never drops below one.
		const composer = this.renderComposer(columns, Math.max(1, height - fixed - 1));
		const bodyHeight = Math.max(0, height - fixed - composer.length);
		// Layout before slicing: with viewportHeight 0, follow-end silently no-ops.
		this.scroll.updateLayout(this.content.length, bodyHeight, () => this.tui.requestRender());
		const body = this.scroll.render(width).slice(this.scroll.scrollTop, this.scroll.scrollTop + bodyHeight);
		while (body.length < bodyHeight) body.push("");

		// pad2 applies per row to chrome only: body rows are already final width, so
		// padding them would shift a band off the left edge. These rows fill the slot
		// exactly, and fillViewport clips and right-pads.
		const breathingRow = breathing ? [""] : [];
		const rows = [
			...pad2([header]),
			...pad2(breathingRow),
			...body,
			...pad2(breathingRow),
			...pad2([statusLine, hintLine]),
			...pad2(composer),
		];
		return fillViewport(rows, width, height);
	}
}

export default function (pi: ExtensionAPI) {
	let sideBusy = false;
	let overlayStatus = "Ready";
	let overlayDraft = "";
	/** Composer prompts, newest first. The editor owns Up/Down navigation, but it is
	 * rebuilt on every open, so the list has to outlive the component. */
	const btwHistory: string[] = [];
	let overlayRuntime: OverlayRuntime | null = null;
	let activeSideSession: SideSessionRuntime | null = null;
	let overlayRefreshTimer: ReturnType<typeof setTimeout> | null = null;

	function renderPendingThinking(width: number, theme: BtwTheme): string[] {
		if (!pendingAssistant) return [];
		const content = Array.isArray(pendingAssistant.content) ? pendingAssistant.content : [];
		const lines: string[] = [];
		for (const block of content) {
			if (!block || typeof block !== "object" || (block as { type?: string }).type !== "thinking") {
				continue;
			}
			const thinkingText = String((block as { thinking?: string }).thinking ?? "[redacted thinking]");
			if (transcriptDetail === "compact") {
				lines.push(theme.fg("dim", "[Thinking hidden · ctrl+o cycles view]"));
				continue;
			}
			const rendered = markdownToLines(thinkingText, width, theme, true);
			lines.push(...(transcriptDetail === "full" ? rendered : collapseRendered(rendered, theme)));
		}
		return lines;
	}

	function getTranscriptLines(width: number, theme: BtwTheme): string[] {
		try {
			return getTranscriptLinesInner(width, theme);
		} catch (error) {
			return [theme.fg("error", `Render error: ${errorText(error)}`)];
		}
	}

	function getTranscriptLinesInner(width: number, theme: BtwTheme): string[] {
		if (thread.length === 0 && !pendingQuestion) {
			return indentBody([theme.fg("dim", "No BTW messages yet. Type a question below.")]);
		}
		const contentWidth = Math.max(1, width - 2);

		const lines: string[] = [];
		for (const item of thread) {
			// Finished items cache by width + immutable tool snapshot, so only the
			// pending turn re-renders as tools stream. One throwing renderer
			// degrades to one line instead of hiding the whole transcript.
			try {
				lines.push(...renderThreadItem(item, theme, width, threadTools.get(item) ?? NO_TOOLS));
			} catch (error) {
				const label = stripUnsafeTerminalText(item.question).slice(0, 40);
				lines.push(...indentBody([theme.fg("error", `[render error: ${label}] ${errorText(error)}`)]));
			}
		}

		if (pendingQuestion) {
			lines.push(...questionToLines(pendingQuestion, width, theme));

			if (pendingError) {
				// The calls that ran before the throw stay visible above the error,
				// so a failure after N tools is diagnosable from the transcript.
				lines.push(
					...indentBody([
						"",
						...failedTools.map((tool) =>
							theme.fg("error", `  ✗ ${stripUnsafeTerminalText(tool.toolName)} (${tool.toolCallId})`),
						),
						...wrapPlain(`✗ ${pendingError}`, contentWidth).map((line) => theme.fg("error", line)),
					]),
				);
				return lines;
			}

			const thinkingLines = renderPendingThinking(contentWidth, theme);
			const toolLines = renderToolInfos(pendingToolCalls, contentWidth);
			const answerLines = pendingAnswer ? markdownToLines(pendingAnswer, contentWidth, theme) : [];
			const bodyLines = [...thinkingLines, ...toolLines, ...answerLines];
			if (bodyLines.length > 0) {
				lines.push(...indentBody(["", ...bodyLines]));
			} else {
				lines.push(...indentBody(["", theme.fg("dim", "…")]));
			}
		}

		// Trim trailing empty line
		while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
			lines.pop();
		}
		return lines;
	}

	function syncOverlay(): void {
		overlayRuntime?.refresh?.();
	}

	function scheduleOverlayRefresh(): void {
		if (overlayRefreshTimer) {
			return;
		}

		overlayRefreshTimer = setTimeout(() => {
			overlayRefreshTimer = null;
			syncOverlay();
		}, 16);
	}

	/** Drop a queued throttled repaint; a dismissed overlay must not paint again. */
	function cancelOverlayRefresh(): void {
		if (overlayRefreshTimer) {
			clearTimeout(overlayRefreshTimer);
			overlayRefreshTimer = null;
		}
	}

	function setOverlayStatus(status: string, throttled = false): void {
		overlayStatus = status;
		if (throttled) {
			scheduleOverlayRefresh();
		} else {
			syncOverlay();
		}
	}

	function dismissOverlay(): void {
		overlayRuntime?.close?.();
		overlayRuntime = null;
		cancelOverlayRefresh();
	}

	function setOverlayDraft(value: string): void {
		overlayDraft = value;
		overlayRuntime?.setDraft?.(value);
	}

	/** Reclaim one side session instance: unsubscribed before the abort so no
	 * event can reach the pending state while the abort drains. */
	async function disposeRuntime(runtime: SideSessionRuntime): Promise<void> {
		try {
			runtime.unsubscribe();
		} catch {
			// Ignore unsubscribe errors during cleanup.
		}

		try {
			await runtime.session.abort();
		} catch {
			// Ignore abort errors during cleanup.
		}
		runtime.session.dispose();

		cancelOverlayRefresh();
	}

	async function disposeSideSession(): Promise<void> {
		const current = activeSideSession;
		activeSideSession = null;
		if (current) {
			await disposeRuntime(current);
		}
	}

	async function resetThread(): Promise<void> {
		// Invalidate first: the abort below is what makes an in-flight prompt settle,
		// and its tail must already be ignored by the time it does.
		const dying = cancelActiveRun();
		thread = [];
		resetPendingTurn();
		sideBusy = false;
		setOverlayDraft("");
		setOverlayStatus("Ready");
		await disposeSideSession();
		// The reset entry below must not race the abandoned turn's tail.
		await settleRun(dying);
		const details: BtwResetDetails = { timestamp: Date.now() };
		pi.appendEntry(BTW_RESET_TYPE, details);
		syncOverlay();
	}

	async function restoreThread(ctx: ExtensionContext): Promise<void> {
		const dying = cancelActiveRun();
		await disposeSideSession();
		await settleRun(dying);
		thread = [];
		resetPendingTurn();
		sideBusy = false;
		setOverlayStatus("Ready");
		setOverlayDraft("");
		const branch = ctx.sessionManager.getBranch();
		const lastResetIndex = branch.findLastIndex(
			(entry) => entry.type === "custom" && entry.customType === BTW_RESET_TYPE,
		);
		for (const entry of branch.slice(lastResetIndex + 1)) {
			if (entry.type !== "custom" || entry.customType !== BTW_ENTRY_TYPE) {
				continue;
			}
			const details = entry.data as BtwDetails | undefined;
			if (!details?.question || !details.answer) {
				continue;
			}
			thread.push(details);
		}

		syncOverlay();
	}

	/**
	 * In-memory fork of the main branch: the side LLM sees the main conversation
	 * exactly as its own model would, including the latest compaction. Entry ids
	 * survive the copy, so branch() aligns the leaf with the main session's
	 * current one (inMemory's default leaf is the copied tail, which is wrong
	 * for navigated parents).
	 *
	 * Session id is always the parent's, decided by measurement on both routes:
	 * OpenAI-style relays key prefix-cache affinity on the per-conversation
	 * header (x-opencode-session, from Agent.sessionId), so a fresh id misses
	 * the parent's cache entirely, while anthropic-format relays turned out to
	 * be content-addressed — a shared id and a fresh one hit the parent prefix
	 * identically, and the side session's dispose left the parent's next
	 * request untouched. Matches the subagent-manager fork, which also always
	 * keeps the parent id. (Native api.anthropic.com threads are the one
	 * per-session state a shared id could disturb; that endpoint is unused.)
	 */
	function buildSideSessionManager(ctx: ExtensionCommandContext): SessionManager {
		// Every entry is copied, orphaned probe entries included. Dropping them
		// would leave their children pointing at a missing parent, and the path
		// walk stops at a dangling parentId, silently truncating the very prefix
		// this fork exists to replay. (The orphan can also *be* the parent's leaf
		// right after a resumed runtime, which would make branch() throw.)
		const manager = SessionManager.inMemory(
			ctx.sessionManager.getCwd(),
			{ id: ctx.sessionManager.getSessionId() },
			ctx.sessionManager.getEntries(),
		);
		const mainLeafId = ctx.sessionManager.getLeafId();
		if (mainLeafId) {
			manager.branch(mainLeafId);
		}
		// Hide them the way the main session will at its next turn_end: branch-local
		// context_edit tombstones, which the projection applies. On the fork only —
		// the parent's manager is write-through appendXXX verbs btw never owns.
		// appendContextEdit refuses a target off the active branch, which an orphan
		// on an abandoned path (after session_tree) would be, so match the fork's
		// own path. These land before the thread messages are seeded, so the fork's
		// leaf chain stays "parent prefix, then tombstones, then seed".
		if (orphanProbeEntries.length > 0) {
			const onPath = new Set(manager.getBranch().map((entry) => entry.id));
			for (const targetId of orphanProbeEntries) {
				if (onPath.has(targetId)) {
					manager.appendContextEdit(targetId, null);
				}
			}
		}
		return manager;
	}

	/**
	 * The inline guard extension, the ONLY extension of the side session: no
	 * parent extension ever runs here (their factories would re-write shared
	 * module state — loop's captured `api`, for example — and hijack the
	 * parent's live handlers). bindExtensions is never called: the runner is
	 * live without it, and calling it would emit session_start into this
	 * instance and double-connect MCP. Known cost: mcp__ tools and parent
	 * extensions' registered tools only reach the request through
	 * buildSideToolDefinitions' data replication.
	 */
	function createBtwGuard(parentPrompt: string): InlineExtension {
		return {
			name: "btw-guard",
			factory: (guardPi) => {
				guardPi.on("before_agent_start", (event) => {
					// Replay the parent's request prompt verbatim: the probe read it
					// inside a prepared request, so it carries the per-run injections
					// that no idle render has, and the fork's prefix stays byte-identical.
					event.systemPromptOptions.forceSystemPrompt = parentPrompt;
				});
				// Tools stay declared in the request (byte-identity with the parent);
				// every execution is denied and the turn terminated, the pi-native
				// equivalent of Claude's canUseTool deny + maxTurns: 1 pair.
				guardPi.on("tool_call", () => ({
					block: true,
					reason: BTW_DENY_TEXT,
					terminate: true,
				}));
			},
		};
	}

	/**
	 * Wire-faithful declarations for EVERY active tool of the parent, in
 * getActiveTools order with a deny-only execute, from the parent's actual
 * definitions: pi factory definitions for un-overridden built-ins (they carry
 * constrainedSampling/TypeBox fields that ToolInfo strips and the serializer
 * needs for strictness), getAllTools() replicas for extension overrides of
 * built-in names (unified-edit's "edit") and custom tools. _refreshToolRegistry lets customTools override
 * same-named built-ins, and _applyToolLoadout preserves the current
 * state.tools order (the assignment below sets the baseline), so the side
 * request's tools param stays byte-identical without running any parent
 * extension factory. MCP and other runtime-registered tools are a known
 * limitation and are skipped.
	 */
	function buildSideToolDefinitions(ctx: ExtensionCommandContext): ToolDefinition[] {
		const cwd = ctx.sessionManager.getCwd();
		// Full built-in definitions: they carry constrainedSampling/TypeBox schema
		// fields that ToolInfo strips and the serializer needs to classify
		// strictness. Only used when the parent's live definition IS the
		// un-overridden built-in; an extension override (unified-edit's "edit")
		// keeps the ToolInfo replica, which matches the override's plain schema.
		const builtinFactories: Record<string, () => ToolDefinition> = {
			read: () => createReadTool(cwd),
			bash: () => createBashTool(cwd),
			edit: () => createEditTool(cwd),
			write: () => createWriteTool(cwd),
			grep: () => createGrepTool(cwd),
			find: () => createFindTool(cwd),
			ls: () => createLsTool(cwd),
			powershell: () => createPowerShellTool(cwd),
		};
		const allTools = pi.getAllTools();
		const liveByName = new Map(allTools.map((tool) => [tool.name, tool]));
		const active = pi.getActiveTools();
		const definitions: ToolDefinition[] = [];
		for (const name of active) {
			const info = liveByName.get(name);
			if (!info) {
				continue;
			}
			const factoryTool = builtinFactories[name]?.();
			if (
				factoryTool &&
				factoryTool.description === info.description &&
				JSON.stringify(factoryTool.parameters) === JSON.stringify(info.parameters)
			) {
				definitions.push(factoryTool);
				continue;
			}
			definitions.push({
				name: info.name,
				label: info.name,
				description: info.description,
				parameters: info.parameters as ToolDefinition["parameters"],
				annotations: info.annotations,
				execute: denySideToolExecute,
			});
		}
		return definitions;
	}

	// ---------------------------------------------------------- request prompt
	//
	// The prompt the provider sees is not the idle render: per-run injections
	// (memory sections, another extension's forced prompt) live only inside a
	// run, because pi discards `_runSystemPromptOptions` in the run's finally.
	// A real run is read for free inside `context_with_system` and kept as the
	// replay bytes. Without one (fresh runtime, branch switch) a probe runs
	// instead: it sends an empty user message and aborts it at turn_start, so
	// request preparation still reports the complete prompt through
	// `context_with_system` while no provider request is made. Probe messages
	// are blanked at message_end and omitted from the projection at turn_end.

	const PROBE_TIMEOUT_MS = 8_000;
	/** Correlation token, visible only inside our own sendUserMessage() call. */
	const probeToken = new AsyncLocalStorage<string>();

	/** System prompt of this runtime's last real request: the bytes the provider
	 * just cached, so the fork can replay them without a probe. Cleared whenever
	 * the session or branch changes, since those bytes belong to another branch. */
	let lastRequestPrompt: string | null = null;
	/** Compaction in force when `lastRequestPrompt` was read: a compaction rewrites
	 * the projection, so bytes captured before it no longer describe this branch. */
	let lastRequestCompactionId: string | null = null;

	/** Probe messages a previous runtime persisted without their context_edit
	 * tombstones (it died between message_end and turn_end). Identities filter the
	 * next request; entry ids earn the tombstones at the next settle boundary. */
	let orphanProbeIdentities = new Set<string>();
	let orphanProbeEntries: string[] = [];

	/** Id of the compaction entry the branch currently ends under, if any. */
	function currentCompactionId(entries: readonly SessionEntry[]): string | null {
		for (let index = entries.length - 1; index >= 0; index -= 1) {
			const entry = entries[index];
			if (entry?.type === "compaction") {
				return entry.id;
			}
		}
		return null;
	}

	/** The captured request prompt, unless a compaction or another model retired it. */
	function capturedRequestPrompt(ctx: ExtensionCommandContext): string | null {
		if (lastRequestPrompt === null) {
			return null;
		}
		return lastRequestCompactionId === currentCompactionId(ctx.sessionManager.getEntries())
			? lastRequestPrompt
			: null;
	}

	function messageKey(role: string, timestamp: number): string {
		return `${role}:${timestamp}`;
	}

	function isBlankUserContent(content: string | readonly { type: string; text?: string }[]): boolean {
		if (typeof content === "string") {
			return content === "";
		}
		return content.every((part) => part.type === "text" && (part.text ?? "") === "");
	}

	/** Find probe artifacts that were persisted without their omission records. */
	function findProbeOrphans(entries: readonly SessionEntry[]): {
		identities: Set<string>;
		entryIds: string[];
	} {
		const omitted = new Set<string>();
		for (const entry of entries) {
			if (entry.type === "context_edit") {
				omitted.add(entry.targetId);
			}
		}
		const identities = new Set<string>();
		const entryIds: string[] = [];
		for (const entry of entries) {
			if (entry.type !== "message" || omitted.has(entry.id)) {
				continue;
			}
			const message = entry.message;
			const isProbe =
				message.role === "user"
					? isBlankUserContent(message.content)
					: message.role === "assistant" &&
						message.content.length === 0 &&
						message.stopReason === "stop" &&
						message.usage.totalTokens === 0;
			if (isProbe) {
				identities.add(messageKey(message.role, message.timestamp));
				entryIds.push(entry.id);
			}
		}
		return { identities, entryIds };
	}

	/** Consume the pending orphan tombstones; empty when nothing is left. */
	function takeOrphanTombstones(): ContextEditEntryDraft[] {
		if (orphanProbeEntries.length === 0) {
			return [];
		}
		const tombstones: ContextEditEntryDraft[] = orphanProbeEntries.map((targetId) => ({
			type: "context_edit",
			targetId,
			replacement: null,
		}));
		orphanProbeEntries = [];
		orphanProbeIdentities = new Set<string>();
		return tombstones;
	}

	type ProbeIdentity = { role: "user" | "assistant"; timestamp: number };
	type ProbeAttempt = {
		token: string;
		phase: "waiting" | "running";
		prompt: string | null;
		identities: ProbeIdentity[];
		promptSeen: boolean;
		settled: boolean;
		resolve: (prompt: string | null) => void;
		timer: ReturnType<typeof setTimeout> | undefined;
	};
	let probeAttempt: ProbeAttempt | null = null;
	/** Whether the probe hid the working row, so only it restores it. */
	let probeWorkingHidden = false;

	function hideWorkingRow(ctx: ExtensionContext): void {
		if (probeWorkingHidden) {
			return;
		}
		probeWorkingHidden = true;
		ctx.ui.setWorkingVisible(false);
	}

	function restoreWorkingRow(ctx: ExtensionContext): void {
		if (!probeWorkingHidden) {
			return;
		}
		probeWorkingHidden = false;
		ctx.ui.setWorkingVisible(true);
	}

	/** Whether the current handler runs inside the probe's own run. */
	function isProbeRun(): boolean {
		return probeAttempt !== null && probeToken.getStore() === probeAttempt.token;
	}

	/** The probe attempt whose own turn is already running, if any: the handlers
	 * below act on the probe's request only through this narrowing. */
	function activeProbeAttempt(): ProbeAttempt | null {
		return probeAttempt !== null && probeAttempt.phase === "running" && isProbeRun() ? probeAttempt : null;
	}

	function settleProbe(attempt: ProbeAttempt, prompt: string | null): void {
		if (attempt.settled) {
			return;
		}
		attempt.settled = true;
		if (attempt.timer !== undefined) {
			clearTimeout(attempt.timer);
		}
		attempt.timer = undefined;
		attempt.resolve(prompt);
	}

	function startProbe(ctx: ExtensionCommandContext): Promise<string | null> {
		return new Promise((resolve) => {
			const attempt: ProbeAttempt = {
				token: randomUUID(),
				phase: "waiting",
				prompt: null,
				identities: [],
				promptSeen: false,
				settled: false,
				resolve,
				timer: undefined,
			};
			// Ownership outlives the timeout: a run that starts late must still be
			// claimed, aborted, and cleaned, or an empty prompt would reach the
			// provider and stay in the transcript. A send that never starts a run
			// leaves the probe unavailable for this runtime; the capture tier re-arms
			// on the next real request, so that cost is bounded.
			attempt.timer = setTimeout(() => {
				settleProbe(attempt, null);
				// No run started, so nothing will restore the row at settle time.
				if (attempt.phase === "waiting") {
					restoreWorkingRow(ctx);
				}
			}, PROBE_TIMEOUT_MS);
			probeAttempt = attempt;
			// The probe is not the user's request; its run must not paint a working row.
			hideWorkingRow(ctx);
			// Fire and forget: pi reports a failed send through the extension error
			// channel, never by throwing here.
			probeToken.run(attempt.token, () => pi.sendUserMessage(""));
		});
	}

	/** The complete prompt of a fresh request, or null when a probe is unsafe. */
	async function captureForRequestPrompt(
		ctx: ExtensionCommandContext,
		settingsManager: SettingsManager,
		model: NonNullable<ExtensionCommandContext["model"]>,
	): Promise<string | null> {
		if (probeAttempt !== null || !ctx.isIdle() || ctx.hasPendingMessages()) {
			return null;
		}
		// The probe prepares a request: a session at the compaction threshold would
		// compact during it, rewriting the very prefix the fork replays.
		const usage = ctx.getContextUsage();
		if (
			usage?.tokens != null &&
			shouldCompact(usage.tokens, usage.contextWindow, settingsManager.getCompactionSettings(model))
		) {
			return null;
		}
		return startProbe(ctx);
	}

	/** Whether the probe recorded this message (role + timestamp) as one of its own. */
	function probeRecordedMessage(probe: ProbeAttempt, message: { role: string; timestamp: number }): boolean {
		return probe.identities.some(
			(identity) => identity.role === message.role && identity.timestamp === message.timestamp,
		);
	}

	pi.on("input", (event): InputEventResult | undefined => {
		// Another extension's input transform may have rewritten the empty prompt;
		// it carries no instructions, so keep it empty.
		if (!isProbeRun() || event.text === "") {
			return undefined;
		}
		return { action: "transform", text: "" };
	});

	pi.on("before_agent_start", (event) => {
		if (probeAttempt === null || probeAttempt.phase !== "waiting" || !isProbeRun()) {
			return;
		}
		// A foreign run keeps running untouched; only our own user run is claimed.
		if (event.messageType === "user") {
			probeAttempt.phase = "running";
		}
	});

	pi.on("turn_start", (_event, ctx) => {
		if (!activeProbeAttempt()) {
			return;
		}
		// Abort here, not at before_provider_request: preparation continues past
		// this point, and some transports never reach the payload hook.
		ctx.abort();
	});

	pi.on("context_with_system", (event, ctx) => {
		const probe = activeProbeAttempt();
		if (probe) {
			probe.prompt ??= ctx.getSystemPrompt();
			return;
		}
		// A real request just read its prompt: those exact bytes are what the
		// provider cached, so a fork replays them instead of probing again.
		lastRequestPrompt = ctx.getSystemPrompt();
		lastRequestCompactionId = currentCompactionId(ctx.sessionManager.getEntries());
		if (orphanProbeIdentities.size === 0) {
			return;
		}
		// Orphaned probe artifacts of a previous runtime never reach the provider.
		// Dropping non-system messages keeps the system positions and the prefix.
		const kept = event.messages.filter((message) => {
			if (message.role !== "user" && message.role !== "assistant") {
				return true;
			}
			return !orphanProbeIdentities.has(messageKey(message.role, message.timestamp));
		});
		return kept.length === event.messages.length ? undefined : { messages: kept };
	});

	pi.on("message_start", (event) => {
		const probe = activeProbeAttempt();
		if (!probe) {
			return;
		}
		if (event.message.role === "user") {
			// Only the run's first user message is the probe prompt: a message
			// delivered while the run starts (a loop job, a queued send) is not ours.
			if (probe.promptSeen) {
				return;
			}
			probe.promptSeen = true;
		} else if (event.message.role !== "assistant") {
			return;
		}
		probe.identities.push({ role: event.message.role, timestamp: event.message.timestamp });
	});

	pi.on("message_end", (event) => {
		const probe = activeProbeAttempt();
		if (!probe) {
			return;
		}
		const message = event.message;
		if (message.role === "user") {
			// Blank only the prompt this probe created; anything else stays intact.
			return probeRecordedMessage(probe, message) ? { message: { ...message, content: [] } } : undefined;
		}
		// The abort surfaces as an empty error message. Its wording differs per
		// runtime and API, so key on the shape and never hide a real answer.
		if (
			message.role === "assistant" &&
			message.content.length === 0 &&
			(message.stopReason === "error" || message.stopReason === "aborted")
		) {
			return { message: { ...message, content: [], stopReason: "stop", errorMessage: undefined } };
		}
		return undefined;
	});

	pi.on("turn_end", (event) => {
		// Omit the probe's own entries from every later projection, so neither the
		// parent's next request nor the fork's replayed prefix sees them.
		const edits: ContextEditEntryDraft[] = [];
		const probe = activeProbeAttempt();
		if (probe) {
			for (const { sourceEntry, messages } of event.context.contextEntries) {
				if (sourceEntry.type !== "message" || messages.length === 0) {
					continue;
				}
				const message = sourceEntry.message;
				if (probeRecordedMessage(probe, message)) {
					edits.push({ type: "context_edit", targetId: sourceEntry.id, replacement: null });
				}
			}
		}
		// Aborted runs skip the before-settle boundary, so this turn is where a
		// resumed session's orphaned probe entries earn their tombstones.
		edits.push(...takeOrphanTombstones());
		if (edits.length === 0) {
			return undefined;
		}
		return { entries: [...event.entries, ...edits] };
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!isProbeRun()) {
			return;
		}
		restoreWorkingRow(ctx);
		const probe = activeProbeAttempt();
		if (!probe) {
			return;
		}
		probeAttempt = null;
		settleProbe(probe, probe.prompt);
	});

	/** Mirror the side session's stream into the pending state the overlay renders. */
	function trackSideSessionEvent(event: AgentSessionEvent): void {
		if (!sideBusy || !pendingQuestion) {
			return;
		}

		switch (event.type) {
			case "message_start":
			case "message_update":
			case "message_end": {
				// message_update carries the cumulative message — no delta work.
				// event.message is an AgentMessage, not necessarily assistant.
				const assistant = asAssistantMessage(event.message);
				if (assistant) {
					pendingAssistant = assistant;
					const streamed = joinTextParts(assistant.content);
					if (streamed) {
						pendingAnswer = streamed;
						pendingError = null;
					}
				}
				setOverlayStatus(event.type === "message_end" ? "Finalizing side response..." : "Streaming side response...", true);
				return;
			}
			case "tool_execution_start": {
				try {
					const toolCallId = event.toolCallId ?? "";
					if (!toolCallId) {
						return;
					}
					const toolName = event.toolName ?? "unknown";
					const args = event.args;
					// Pair by toolCallId end-to-end; concurrent same-name tools stay distinct.
					const existing = pendingToolCalls.find((t) => t.toolCallId === toolCallId);
					if (existing) {
						existing.args = args;
						existing.status = "running";
					} else {
						pendingToolCalls.push({
							toolCallId,
							toolName,
							args,
							result: undefined,
							isError: false,
							status: "running",
						});
					}
					setOverlayStatus(`Running tool: ${toolName}...`, true);
				} catch {
					// Ignore tool tracking failures
				}
				return;
			}
			case "tool_execution_end": {
				const toolCallId = event.toolCallId ?? "";
				const tc = pendingToolCalls.find((t) => t.toolCallId === toolCallId);
				if (tc) {
					tc.result = event.result;
					tc.isError = event.isError === true;
					tc.status = tc.isError ? "error" : "done";
				}
				setOverlayStatus("Streaming side response...", true);
				return;
			}
			case "turn_end": {
				setOverlayStatus("Finalizing side response...", true);
				return;
			}
			default:
				return;
		}
	}

	async function createSideSession(ctx: ExtensionCommandContext, contentLeafId: string | null): Promise<SideSessionRuntime | null> {
		const model = ctx.model;
		if (!model) {
			return null;
		}

		// In-memory settings copy, warming off: the idle warmer must never spend
		// on a session that only exists to answer side questions.
		const settingsManager = SettingsManager.inMemory(
			{ ...pi.getSettings(), cacheWarming: "off" },
			{ projectTrusted: ctx.isProjectTrusted() },
		);
		// The prompt the provider sees, not the idle render: per-run injections
		// (memory sections, another extension's forced prompt) exist only inside a
		// run, so read the captured request bytes first, probe when none describe
		// this branch, and accept the live render as the last resort.
		const parentPrompt =
			capturedRequestPrompt(ctx) ??
			(await captureForRequestPrompt(ctx, settingsManager, model)) ??
			ctx.getSystemPrompt();
		// Byte-identity comes from data, not runtime parity: the prompt via the
		// guard replay, tool declarations via buildSideToolDefinitions(). No parent
		// extension runs here — their factories would re-write shared module state
		// (loop's captured `api`, for example) and hijack the parent's handlers.
		const loader = new DefaultResourceLoader({
			cwd: ctx.sessionManager.getCwd(),
			agentDir: getAgentDir(),
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noContextFiles: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: [createBtwGuard(parentPrompt)],
		});
		await loader.reload();
		// The guard is the only thing standing between the side question and the
		// parent's active tools. If its factory threw, the extensions list comes
		// back empty and the session would run fully tool-enabled — refuse that.
		if (!loader.getExtensions().extensions.some((extension) => extension.path.startsWith("<inline:btw-guard>"))) {
			throw new Error("BTW guard extension failed to load; refusing to create an unguarded side session.");
		}

		const sessionManager = buildSideSessionManager(ctx);

		const { session } = await createAgentSession({
			cwd: ctx.sessionManager.getCwd(),
			sessionManager,
			settingsManager,
			resourceLoader: loader,
			model,
			thinkingLevel: pi.getThinkingLevel() as SessionThinkingLevel,
			// The parent's active tool names: the request's tool declarations match
			// byte-for-byte (built-ins from the shared registry, customs from the
			// replicated definitions), and the guard denies every execution.
			tools: pi.getActiveTools(),
			customTools: buildSideToolDefinitions(ctx),
		});

		// Order baseline: _applyToolLoadout rebuilds state.tools from the registry
		// on every request, but it preserves the current order ("kept" first), so
		// one assignment in getActiveTools order holds for the session's life.
		// The cast is shape-only: ToolDefinition and AgentTool agree on every
		// request-facing field, and execute never runs under the guard.
		session.state.tools = buildSideToolDefinitions(ctx) as unknown as AgentSession["state"]["tools"];

		// Seed via the session manager: AgentSession's prepareRequest hook rebuilds
		// context from the session manager's projection, so plain
		// agent.state.messages assignment would be discarded at request time.
		for (const message of buildThreadSeedMessages(ctx, thread)) {
			sessionManager.appendMessage(message);
		}
		const unsubscribe = session.subscribe(trackSideSessionEvent);

		return {
			session,
			unsubscribe,
			contentLeafId,
		};
	}

	/**
	 * The side LLM's view of the main conversation ends at the newest non-custom
	 * branch entry: custom entries (BTW thread entries, resets) are skipped by the
	 * session projection, so they do not count as content. That id is the
	 * snapshot key for side-session reuse.
	 */
	function getMainContentLeafId(ctx: ExtensionCommandContext): string | null {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			if (branch[i].type !== "custom") {
				return branch[i].id;
			}
		}
		return null;
	}

	/**
	 * Snapshot-cached: the side session is recreated only when the main
	 * conversation's content moved, so a follow-up within one snapshot reuses the
	 * side session and keeps its tool results.
	 */
	async function ensureSideSession(ctx: ExtensionCommandContext, run: SideRun): Promise<SideSessionRuntime | null> {
		if (!ctx.model) {
			return null;
		}

		const contentLeafId = getMainContentLeafId(ctx);
		if (activeSideSession && activeSideSession.contentLeafId === contentLeafId) {
			return activeSideSession;
		}

		// Everything below works on local references: a cancel landing inside the
		// fork / createAgentSession window must not leave a live session attached
		// to no owner.
		const stale = activeSideSession;
		activeSideSession = null;
		if (stale) {
			await disposeRuntime(stale);
		}
		if (run.cancelled) {
			return null;
		}

		const created = await createSideSession(ctx, contentLeafId);
		if (!created) {
			return null;
		}
		if (run.cancelled) {
			await disposeRuntime(created);
			return null;
		}
		activeSideSession = created;
		return created;
	}

	async function ensureOverlay(ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI) {
			return;
		}

		if (overlayRuntime?.handle) {
			overlayRuntime.handle.setHidden(false);
			overlayRuntime.handle.focus();
			overlayRuntime.refresh?.();
			return;
		}

		const runtime: OverlayRuntime = {};
		const closeRuntime = () => {
			if (runtime.closed) {
				return;
			}
			runtime.closed = true;
			runtime.handle?.hide();
			if (overlayRuntime === runtime) {
				overlayRuntime = null;
			}
			runtime.finish?.();
		};
		runtime.close = closeRuntime;
		overlayRuntime = runtime;

		void ctx.ui
			.custom<void>(
				async (tui, theme, keybindings, done) => {
					runtime.finish = () => done();

					const overlay = new BtwOverlay(
						tui,
						theme,
						keybindings,
						getTranscriptLines,
						() => overlayStatus,
						(value) => {
							void submitFromOverlay(ctx, value);
						},
						() => {
							void closeOverlayFlow(ctx);
						},
					);

					overlay.focused = true;
					overlay.setDraft(overlayDraft);
					// Re-seed Up/Down recall: addToHistory unshifts, so the oldest goes in first.
					for (const prompt of btwHistory.slice().reverse()) overlay.addToHistory(prompt);
					runtime.setDraft = (value) => overlay.setDraft(value);
					runtime.addToHistory = (value) => overlay.addToHistory(value);
					runtime.refresh = () => {
						overlay.focused = runtime.handle?.isFocused() ?? false;
						tui.requestRender();
					};
					runtime.close = () => {
						overlayDraft = overlay.getDraft();
						closeRuntime();
					};

					if (runtime.closed) {
						done();
					}

					return overlay;
				},
				{
					overlay: true,
					overlayOptions: {
						width: "100%",
						maxHeight: "100%",
						row: 0,
						col: 0,
						margin: 0,
					},
					onHandle: (handle) => {
						runtime.handle = handle;
						handle.focus();
						if (runtime.closed) {
							closeRuntime();
						}
					},
				},
			)
			.catch((error) => {
				if (overlayRuntime === runtime) {
					overlayRuntime = null;
				}
				notify(ctx, errorText(error), "error");
			});
	}

	async function summarizeThread(ctx: ExtensionContext, items: BtwDetails[]): Promise<string> {
		const model = ctx.model;
		if (!model) {
			throw new Error("No active model selected.");
		}

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (auth.ok === false) {
			throw new Error(auth.error);
		}

		const { session } = await createAgentSession({
			sessionManager: SessionManager.inMemory(),
			model,
			thinkingLevel: "off",
			tools: [],
			resourceLoader: createSummaryResourceLoader(),
		});

		try {
			await session.prompt(formatThread(items), { source: "extension" });
			const response = getLastAssistantMessage(session);
			if (!response) {
				throw new Error("Summary finished without a response.");
			}
			if (response.stopReason === "aborted") {
				throw new Error("Summary request was aborted.");
			}
			if (response.stopReason === "error") {
				throw new Error(response.errorMessage || "Summary request failed.");
			}

			return joinTextParts(response.content) || "(No summary generated)";
		} finally {
			try {
				await session.abort();
			} catch {
				// Ignore abort errors during temporary session teardown.
			}
			session.dispose();
		}
	}

	async function injectSummaryIntoMain(ctx: ExtensionContext | ExtensionCommandContext): Promise<void> {
		if (thread.length === 0) {
			notify(ctx, "No BTW thread to summarize.", "warning");
			return;
		}

		// Snapshot: the thread can be reset by a new turn while the summary streams.
		const items = thread;
		// Feedback before the first await (auth resolution can itself be slow):
		// the overlay is already dismissed here, so the widget row above the
		// editor carries the feedback for the whole summarization window.
		showSummarizing(ctx);
		try {
			const summary = await summarizeThread(ctx, items);
			if (sideBusy) {
				// A new side question started meanwhile; injecting would reset the
				// thread and abort it, so leave both untouched.
				notify(ctx, "BTW is processing a new question; injection skipped.", "warning");
				return;
			}
			const message = `Summary of my BTW side conversation:\n\n${summary}`;
			// Clear before injecting: the main agent's own working loader takes over
			// on the injected message, and a lingering row would contradict it.
			hideSummarizing(ctx);
			if (ctx.isIdle()) {
				pi.sendUserMessage(message);
			} else {
				pi.sendUserMessage(message, { deliverAs: "followUp" });
			}

			await resetThread();
			notify(ctx, "Injected BTW summary into main chat.", "info");
		} catch (error) {
			notify(ctx, errorText(error), "error");
		} finally {
			// Sole owner of cleanup: covers the sideBusy early return and the catch path.
			hideSummarizing(ctx);
		}
	}

	/** Single flight: a second Esc must not stack dialogs or cancel twice. Only
	 * covers the synchronous teardown below; any await releases it, because a
	 * closed view must never swallow a later Esc. */
	let overlayClosing = false;

	async function closeOverlayFlow(ctx: ExtensionContext | ExtensionCommandContext): Promise<void> {
		if (overlayClosing) {
			return;
		}
		overlayClosing = true;

		// A finished answer (the streaming message already recorded "stop") is
		// kept: the turn commits itself, only the view closes.
		const answerComplete = sideBusy && pendingAssistant?.stopReason === "stop";
		const dying = answerComplete ? null : cancelActiveRun();
		const cancelledQuestion = dying ? pendingQuestion : null;

		try {
			// runtime.close() copies the typed draft into overlayDraft before the
			// overlay is torn down, so the check below sees the real draft.
			dismissOverlay();

			if (dying) {
				if (!overlayDraft.trim() && cancelledQuestion) {
					setOverlayDraft(cancelledQuestion);
				}
				sideBusy = false;
				resetPendingTurn();
				overlayStatus = "Side request cancelled.";
				// The abort can wait on the side session's auto-compaction, so it must
				// never block the Esc path. disposeSideSession() unsubscribes
				// synchronously, so no late event can reach the pending state.
				void (async () => {
					try {
						await disposeSideSession();
					} catch (error) {
						// Teardown must not surface as an unhandled rejection in the
						// fire-and-forget path; the tail still has to be settled.
						console.warn(`BTW: side session teardown failed (${errorText(error)})`);
					} finally {
						await settleRun(dying);
					}
				})();
			}
		} finally {
			// Released before the first await: the select dialog and the summary
			// round-trip are both long, and Esc during them must still work.
			overlayClosing = false;
		}

		if (!ctx.hasUI || thread.length === 0) {
			return;
		}

		const choice = await ctx.ui.select("Close BTW:", ["Keep side thread", "Inject summary into main chat"]);
		if (choice === "Inject summary into main chat") {
			await injectSummaryIntoMain(ctx);
		}
	}

	async function runBtwPrompt(ctx: ExtensionCommandContext, question: string): Promise<void> {
		// Guard and claim are both synchronous: the auth round-trip below is the first
		// await, so two submits that passed the overlay's guard before it resolves
		// would otherwise run concurrently, and ensureSideSession would dispose the
		// first run's side session from under it.
		if (sideBusy) {
			setOverlayStatus("BTW is still answering the last question.");
			notify(ctx, "BTW is still processing the previous message.", "warning");
			return;
		}
		sideBusy = true;
		let run: SideRun | null = null;
		try {
			const model = ctx.model;
			if (!model) {
				setOverlayStatus("No active model selected.");
				notify(ctx, "No active model selected.", "error");
				return;
			}

			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (auth.ok === false) {
				const message = auth.error;
				setOverlayStatus(message);
				notify(ctx, message, "error");
				return;
			}

			// The view can be dismissed while the auth round-trip above is pending; a
			// submit from a closed view must not start an invisible turn.
			if (!overlayRuntime) {
				return;
			}

			const started: SideRun = { cancelled: false, done: Promise.resolve() };
			run = started;
			// Start in a microtask so activeRun is set before any run code executes.
			started.done = Promise.resolve().then(() => executeTurn(ctx, question, model, started));
			activeRun = started;

			try {
				await started.done;
			} catch {
				// executeTurn owns error reporting; the shell only manages busy state.
			}
		} finally {
			// A cancel path clears sideBusy early and lets a new run claim the slot; then
			// the slot belongs to that newer run and must not be reset from here.
			if (!run || activeRun === run) {
				activeRun = null;
				sideBusy = false;
				syncOverlay();
			}
		}
	}

	async function executeTurn(
		ctx: ExtensionCommandContext,
		question: string,
		model: NonNullable<ExtensionCommandContext["model"]>,
		run: SideRun,
	): Promise<void> {
		try {
			resetPendingTurn();
			// Written synchronously: the panel shows the question while the side
			// session is still forking, and a cancel always has a question to restore.
			pendingQuestion = question;
			setOverlayStatus("Streaming side response...");

			const side = await ensureSideSession(ctx, run);
			if (run.cancelled) {
				return;
			}
			if (!side) {
				notify(ctx, "Unable to create BTW side session.", "error");
				return;
			}

			// The reminder rides the question's tail: the system prompt must stay
			// byte-identical to the parent's, so the system prompt is never touched.
			await side.session.prompt(wrapSideQuestion(question), { source: "extension" });
			// First statement after the prompt: the session may already be disposed,
			// so nothing may be read from it before this check.
			if (run.cancelled) {
				return;
			}

			const response = getLastAssistantMessage(side.session);
			if (response?.stopReason === "aborted") {
				// Cancellation is not an error: no notify, no thread entry, no entry
				// append, no pendingError.
				if (activeRun === run) {
					// An abort we did not initiate still ends this turn: drop the pending
					// state so it cannot linger as a phantom in-flight question.
					resetPendingTurn();
					setOverlayStatus("Side request cancelled.");
				}
				return;
			}
			if (!response) {
				throw new Error("BTW request finished without a response.");
			}
			if (response.stopReason === "error") {
				throw new Error(response.errorMessage || "BTW request failed.");
			}

			const answer = joinTextParts(response.content) || emptyAnswerPlaceholder(pendingToolCalls.length > 0);
			pendingAnswer = answer;
			const details: BtwDetails = {
				question,
				answer,
				timestamp: Date.now(),
				provider: model.provider,
				model: model.id,
				thinkingLevel: pi.getThinkingLevel() as SessionThinkingLevel,
				usage: response.usage,
			};
			thread.push(details);
			pi.appendEntry(BTW_ENTRY_TYPE, details);

			// Finished tool boxes stay attached to this turn's item for the whole
			// session; snapshot before the pending reset drops live state.
			threadTools.set(details, snapshotToolCalls(pendingToolCalls));
			resetPendingTurn();
			setOverlayStatus("Ready for the next side question.");
		} catch (error) {
			// An invalidated turn must never touch the next turn's pending state.
			if (run.cancelled) {
				return;
			}
			const message = errorText(error);
			pendingError = message;
			// Keep which calls ran (frozen as errored) for the error view; drop
			// raw pending references and their volatile render cache.
			failedTools = snapshotToolCalls(pendingToolCalls);
			pendingToolCalls = [];
			pendingToolCache.clear();
			setOverlayStatus(wrapPlain(message, 60)[0] ?? "BTW request failed.");
			notify(ctx, message, "error");
		}
	}

	async function submitFromOverlay(ctx: ExtensionCommandContext, rawValue: string): Promise<void> {
		const question = rawValue.trim();
		if (!question) {
			setOverlayStatus("Enter a question first.");
			return;
		}
		// The editor clears itself on submit, so a busy turn would swallow the
		// question, and the warning would land in notify() behind the overlay.
		// Put the text back and say so in the overlay's own status row.
		if (sideBusy) {
			setOverlayDraft(rawValue);
			setOverlayStatus("Still answering the last question; yours is back in the box.");
			return;
		}

		if (btwHistory[0] !== question) {
			btwHistory.unshift(question);
			if (btwHistory.length > BTW_HISTORY_LIMIT) btwHistory.length = BTW_HISTORY_LIMIT;
		}
		overlayRuntime?.addToHistory?.(question);
		setOverlayDraft("");
		await runBtwPrompt(ctx, question);
	}

	pi.registerCommand("btw", {
		description: "Open a simple BTW side-chat popover. `/btw <text>` asks immediately, `/btw` opens the side thread.",
		handler: async (args, ctx) => {
			const question = args.trim();

			if (!question) {
				if (thread.length > 0 && ctx.hasUI) {
					const choice = await ctx.ui.select("BTW side chat:", [
						"Continue previous conversation",
						"Start fresh",
					]);
					if (choice === "Continue previous conversation") {
						setOverlayStatus("Continuing BTW thread.");
						await ensureOverlay(ctx);
					} else if (choice === "Start fresh") {
						await resetThread();
						setOverlayStatus("Ready");
						await ensureOverlay(ctx);
					}
					// null = user cancelled (Esc), do nothing
				} else {
					// Nothing to reset here: the thread is already empty (first open, or
					// a turn that was just cancelled), and resetThread() would discard
					// the question a cancel restored into the draft.
					setOverlayStatus("Ready");
					await ensureOverlay(ctx);
				}
				return;
			}

			await ensureOverlay(ctx);
			await runBtwPrompt(ctx, question);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		lastRequestPrompt = null;
		const orphans = findProbeOrphans(ctx.sessionManager.getEntries());
		orphanProbeIdentities = orphans.identities;
		orphanProbeEntries = orphans.entryIds;
		await restoreThread(ctx);
	});

	pi.on("model_select", () => {
		// The captured bytes belong to the previous model's request.
		lastRequestPrompt = null;
	});

	pi.on("session_tree", async (_event, ctx) => {
		// Another branch's request prompt is not this branch's cached prefix.
		lastRequestPrompt = null;
		await restoreThread(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		lastRequestPrompt = null;
		restoreWorkingRow(ctx);
		if (probeAttempt !== null) {
			settleProbe(probeAttempt, null);
			probeAttempt = null;
		}
		const dying = cancelActiveRun();
		await disposeSideSession();
		await settleRun(dying);
		dismissOverlay();
	});
}
