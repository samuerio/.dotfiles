/**
 * Re-invoking the pi CLI from a child process or a new tmux pane: the argv
 * preamble that starts this pi build, plus POSIX single-quoting to assemble it
 * into a shell command line. Both helpers are stateless, so the per-extension
 * module instance that pi's loader creates does not matter.
 */

import { existsSync } from "node:fs";
import * as path from "node:path";

/** Quote a value as one POSIX shell word (an embedded `'` becomes `'"'"'`). */
export function shellQuote(value: string): string {
	if (value.length === 0) return "''";
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * argv preamble that re-invokes pi: the running entry script while it still
 * exists on disk, the runtime binary itself for a packaged pi, and `pi` from
 * PATH when the runtime is a generic node/bun.
 */
export function getPiInvocationParts(): string[] {
	const currentScript = process.argv[1];
	if (currentScript && existsSync(currentScript)) {
		return [process.execPath, currentScript];
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return [process.execPath];
	}

	return ["pi"];
}
