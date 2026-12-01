import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, type AutocompleteItem } from "@earendil-works/pi-tui";

// ─── Action definitions (prompts migrated verbatim from agents/skills/explain/SKILL.md) ───

interface ExplainAction {
	value: string; // flag spelling, e.g. "--what"; parsed by exact match only
	label: string; // completion list title (the flag itself)
	description: string; // one-line completion hint
	prompt: string; // full rule text
}

const ACTIONS: ExplainAction[] = [
	{
		value: "--what",
		label: "--what",
		description: "What it is and what problem it solves",
		prompt: "Explain what it is and what problem it solves.",
	},
	{
		value: "--13y",
		label: "--13y",
		description: "For a 13-year-old, explain so they can understand",
		prompt: "Explain this in a way a 13-year-old can understand.",
	},
	{
		value: "--ascii",
		label: "--ascii",
		description: "Explain using ASCII art diagrams",
		prompt: "Explain this using ASCII art diagrams.",
	},
	{
		value: "--hist",
		label: "--hist",
		description: "Development history as a motivation chain",
		prompt:
			"Explain the development history as a motivation chain — walk through each generation along its evolution path and describe what problem each step was created to solve.",
	},
	{
		value: "--impl",
		label: "--impl",
		description: "How it is implemented",
		prompt: "Explain how it is implemented.",
	},
	{
		value: "--shape",
		label: "--shape",
		description: "The input/output shape",
		prompt: "Explain the input/output shape.",
	},
	{
		value: "--learn",
		label: "--learn",
		description: "Learning path, principles up to abstraction",
		prompt: `Explain the learning path — lay out the steps for learning this target from the underlying principles up to the high-level abstraction.

Examples:

Git: hand-written commands -> object model (commit/tree/blob) -> branch mechanics -> GUI.
Database: SQL -> indexes -> execution plans -> ORM.`,
	},
	{
		value: "--cmp",
		label: "--cmp",
		description: "Horizontal comparison with 2-4 peers",
		prompt: `Explain by horizontal comparison.

1. Pick 2–4 representative peers. Prefer peers that expose different design choices rather than several nearly identical alternatives.
2. Establish a small set of shared comparison dimensions first, such as core abstraction, consistency, persistence, concurrency model, latency/throughput, scaling, and typical use cases. Choose only dimensions relevant to the target.
3. For each peer, open with its **design philosophy**: a one-line summary followed by 3–5 concrete supporting characteristics (e.g. "extreme minimalism = extreme speed" → multi-threaded, slab allocation, no replication, single data type). This is a summary framing, not the full comparison — then compare the peer against the target from the perspective of **design choice → consequence**. Do not merely enumerate features.
4. Frame each pairwise comparison as the question a reader would actually ask (e.g. "both do X, so where's the real difference?"), not a flat "A vs B" label.
5. For important differences, give a concrete code snippet, command, or operation — not just a described scenario — that makes the distinction tangible. If a wrong choice between the target and a peer is common in practice, this is a good place to show the incorrect usage and the corrected one side by side, instead of a plain example.
6. State the central tradeoff explicitly: what capability or guarantee is gained, and what cost or constraint is accepted in exchange.
7. End with 2–5 transferable rules that generalize beyond the named products. Phrase them as decision principles the reader can reuse in another system, and illustrate at least the non-obvious ones with a short code/pseudocode block.

Keep the target as the center of the comparison. The goal is to explain **why these systems differ and when those differences matter**, not to rank them globally.

When a claim depends strongly on version, configuration, workload, or deployment topology, qualify it instead of presenting a benchmark number or implementation detail as universal.

Suggested output shape:

- comparison dimensions / compact table
- target vs each peer, one subsection per pair, framed as a question (include a misuse/anti-pattern example here if a wrong choice is common)
- overall tradeoff map or decision axes (an ASCII diagram works well when the axes are spatial, e.g. latency vs durability)
- transferable rules, code-illustrated where non-obvious

Examples:

Go Mutex: Go Mutex vs Java synchronized vs Rust Mutex vs C++ mutex
  → tradeoff: richer safety semantics (ownership / poisoning / monitors) vs minimal overhead
  → rule: same memory-model problem; pick the primitive by safety guarantees you need, not by language habit.
Redis: Redis vs MySQL vs Memcached vs etcd
  → tradeoff: speed vs durability vs simplicity vs strong consensus
  → rule: place the workload on the speed / consistency / durability axes first, then pick the system at that coordinate.`,
	},
];

const DEFAULT_ACTION = ACTIONS.find((a) => a.value === "--what")!;
const ACTION_VALUES = ACTIONS.map((a) => a.value).join(", ");

// ─── Prompt construction ─────────────────────────────────────────

function buildPrompt(action: ExplainAction, targetArgs: string): string {
	return [targetArgs.trim(), action.prompt].filter(Boolean).join("; ");
}

// ─── Argument parsing ────────────────────────────────────────────

/**
 * Grammar: /explain [--what|--13y|--ascii|--hist|--impl|--shape|--learn|--cmp] [target text].
 * Strict: the FIRST token must equal a flag string exactly (case-sensitive,
 * no abbreviations; "what", "-what", "--What" are all target text). A flag in
 * any other position stays target text, so the rest of the line is the target
 * verbatim. No flag defaults to --what with the whole argument text as the
 * target, so print/JSON mode needs no special case and no menu exists.
 */
export function parseExplainArgs(
	args: string,
): { action: ExplainAction; target: string } {
	const trimmed = args.trim();
	const first = trimmed.split(/\s+/)[0] ?? "";
	const action = ACTIONS.find((a) => a.value === first);
	if (!action) return { action: DEFAULT_ACTION, target: trimmed };
	return { action, target: trimmed.slice(first.length).trim() };
}

// ─── Extension registration ──────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerCommand("explain", {
		description: `Explain: [${ACTION_VALUES}] [target text]; --what when no flag`,
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const toCompletion = (a: ExplainAction) => ({
				value: a.value,
				label: a.label,
				description: a.description,
			});
			if (!prefix) return ACTIONS.map(toCompletion);
			const matches = fuzzyFilter(ACTIONS, prefix, (a) => a.value);
			return matches.length ? matches.map(toCompletion) : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const { action, target } = parseExplainArgs(args);
			// pi executes extension commands immediately even while streaming,
			// but sendUserMessage without deliverAs throws then (prompt silently
			// dropped); compaction throws even earlier. waitForIdle covers both.
			await ctx.waitForIdle();
			pi.sendUserMessage(buildPrompt(action, target));
		},
	});
}
