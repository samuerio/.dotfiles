/**
 * Handoff extension - transfer context to a new focused session
 *
 * Instead of compacting (which is lossy), handoff extracts what matters
 * for your next task and creates a new session with a generated prompt.
 *
 * Usage:
 *   /handoff now implement this for teams as well
 *   /handoff execute phase one of the plan
 *   /handoff check other places that need this fix
 *
 * The generated prompt appears as a draft in the editor for review/editing.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type UserMessage } from "@earendil-works/pi-ai/compat";
import { extractText, resolveWorkerModel, workerComplete } from "./lib/worker.ts";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

const SYSTEM_PROMPT = `You are a context transfer assistant. Given a conversation history and the user's goal for a new thread, generate a focused prompt that:

1. Summarizes relevant context from the conversation (decisions made, approaches taken, key findings)
2. Lists any relevant files that were discussed or modified
3. Clearly states the next task based on the user's goal
4. Is self-contained - the new thread should be able to proceed without the old conversation

Format your response as a prompt the user can send to start the new thread. Be concise but include all necessary context. Do not include any preamble like "Here's the prompt" - just output the prompt itself.

Example output format:
## Context
We've been working on X. Key decisions:
- Decision 1
- Decision 2

Files involved:
- path/to/file1.ts
- path/to/file2.ts

## Task
[Clear description of what to do next based on user's goal]`;

function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		return entry.message;
	}
	if (entry.type === "compaction") {
		return {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		};
	}
	return undefined;
}

function toMessages(entries: SessionEntry[]): AgentMessage[] {
	return entries.map(entryToMessage).filter((message) => message !== undefined);
}

function getHandoffMessages(branch: SessionEntry[]): AgentMessage[] {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "compaction") continue;
		// The summary replaces everything before firstKeptEntryId, so the handoff
		// keeps the summary plus the entries it does not already cover.
		const firstKeptIndex = branch.findIndex((other) => other.id === entry.firstKeptEntryId);
		const kept = firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, i) : [];
		return toMessages([entry, ...kept, ...branch.slice(i + 1)]);
	}
	return toMessages(branch);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("handoff", {
		description: "Transfer context to a new focused session",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("handoff requires interactive mode", "error");
				return;
			}

			// Resolve the worker model from modes.json (project, then global).
			// The handoff prompt is generated with the worker model and its
			// thinking level, independent of the current session model.
			const resolved = resolveWorkerModel(ctx.cwd, ctx.modelRegistry);
			if (!resolved.ok) {
				ctx.ui.notify(resolved.error, "error");
				return;
			}
			const model = resolved.model;
			const workerSpec = resolved.spec;
			const goal = args.trim();
			if (!goal) {
				ctx.ui.notify("Usage: /handoff <goal for new thread>", "error");
				return;
			}

			// Gather conversation context from current branch. If the branch was compacted,
			// include the compaction summary plus entries from firstKeptEntryId onward.
			const messages = getHandoffMessages(ctx.sessionManager.getBranch());

			if (messages.length === 0) {
				ctx.ui.notify("No conversation to hand off", "error");
				return;
			}

			// Convert to LLM format and serialize
			const llmMessages = convertToLlm(messages);
			const conversationText = serializeConversation(llmMessages);
			const currentSessionFile = ctx.sessionManager.getSessionFile();

			// Generate the handoff prompt with loader UI
			// A provider failure used to resolve the same null an Esc produces, so
			// the caller could not tell them apart and reported "Cancelled". The
			// failure rides out through done: once the component mounts, nothing
			// else can settle this promise.
			const result = await ctx.ui.custom<string | { error: string } | null>((tui, theme, _kb, done) => {
				const loader = new BorderedLoader(tui, theme, `Generating handoff prompt...`);
				loader.onAbort = () => done(null);

				const doGenerate = async () => {
					const userMessage: UserMessage = {
						role: "user",
						content: [
							{
								type: "text",
								text: `## Conversation History\n\n${conversationText}\n\n## User's Goal for New Thread\n\n${goal}`,
							},
						],
						timestamp: Date.now(),
					};

					// One-shot worker call through the shared helper (mechanism
					// notes live on workerComplete in lib/worker.ts).
					const response = await workerComplete(
						model,
						ctx.modelRegistry,
						ctx.sessionManager.getSessionId?.(),
						{ systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
						{
							signal: loader.signal,
							reasoningEffort: workerSpec.thinkingLevel,
						},
					);

					if (response.stopReason === "aborted") {
						return null;
					}

					// complete resolves (never throws) on request failures:
					// surface the provider's errorMessage instead of silently
					// producing an empty handoff prompt below.
					if (response.stopReason === "error") {
						throw new Error(
							`handoff generate failed: ${response.errorMessage ?? response.stopReason}`,
						);
					}

					return extractText(response);
				};

				doGenerate()
					.then(done)
					.catch((err) =>
						done({ error: err instanceof Error ? err.message : String(err) }),
					);

				return loader;
			});

			if (result === null) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}

			if (typeof result === "object") {
				ctx.ui.notify(`Handoff generation failed: ${result.error}`, "error");
				return;
			}

			// Let user edit the generated prompt
			const editedPrompt = await ctx.ui.editor("Edit handoff prompt", result);

			if (editedPrompt === undefined) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}

			// Create new session with parent tracking. Use the replacement-session
			// context for post-switch UI work; the original ctx is stale after a
			// successful session replacement.
			const newSessionResult = await ctx.newSession({
				parentSession: currentSessionFile,
				withSession: async (replacementCtx) => {
					replacementCtx.ui.setEditorText(editedPrompt);
					replacementCtx.ui.notify("Handoff ready. Submit when ready.", "info");
				},
			});

			if (newSessionResult.cancelled) {
				ctx.ui.notify("New session cancelled", "info");
			}
		},
	});
}
