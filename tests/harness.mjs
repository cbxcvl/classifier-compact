// Shared harness for the classifier-compaction tests.
//
// Loads the extension under test, fakes the parts of pi the hook touches, and
// collects pass/fail lines. No test framework: `node --experimental-strip-types`
// runs these files directly.

const EXT = new URL("../extensions/classifier-compact.ts", import.meta.url).href;

/** Load a fresh module instance so module-level preview state never leaks between cases. */
export async function loadExt() {
	const handlers = {};
	const commands = {};
	const mod = await import(`${EXT}?instance=${Math.random()}`);
	mod.default({
		on: (name, fn) => (handlers[name] = fn),
		registerCommand: (name, def) => (commands[name] = def),
	});
	return { handlers, commands };
}

export const u = (content, timestamp) => ({ role: "user", content, timestamp });
export const a = (content, timestamp) => ({
	role: "assistant",
	content: [{ type: "text", text: content }],
	timestamp,
});

/**
 * A fake extension context. `scores` feeds the classifier one score per call in
 * order; `classifyImpl` replaces it entirely for error-path cases.
 */
export function ctxFor({ scores, classifyImpl, hasUI = true, mode = "tui", editor, polisher } = {}) {
	const notes = [];
	const state = { calls: 0, notes };
	const ctx = {
		mode,
		hasUI,
		ui: {
			notify: (message, level) => notes.push(`${level ?? "info"}: ${message}`),
			editor: editor ?? (async (_title, prefill) => prefill),
		},
		modelRegistry: {
			findOfType: () => ({ id: "drex-latest", provider: "nace" }),
			find: () => ({ id: "polish" }),
			hasConfiguredAuth: () => true,
			complete: async () => ({ content: [{ type: "text", text: "POLISHED" }] }),
			classify: async (_model, context) => {
				state.calls++;
				if (classifyImpl) return classifyImpl(context.state.span, context);
				const score = Array.isArray(scores) ? (scores[state.calls - 1] ?? 3) : 3;
				return {
					stopReason: "stop",
					answers: {
						value: { type: "score", score },
						role: { type: "choice", probabilities: { state: 0.9, goal: 0.05 } },
					},
				};
			},
			...(polisher ? { complete: polisher } : {}),
		},
	};
	return { ctx, state };
}

export function prep(overrides = {}) {
	return {
		firstKeptEntryId: "first-kept",
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 157496,
		messagesToSummarize: [u("goal", 1), a("done", 2)],
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: {},
		...overrides,
	};
}

export const runCompact = (handlers, ctx, preparation = prep(), extra = {}) =>
	handlers.session_before_compact(
		{
			preparation,
			branchEntries: [],
			reason: "manual",
			willRetry: false,
			signal: extra.signal ?? new AbortController().signal,
			...extra,
		},
		ctx,
	);

/**
 * Mimics pi's compaction path: `emit()` swallows handler exceptions and falls
 * back to the default summarizer, and a `cancel` result aborts. Tests assert on
 * `writes` so a regression that writes without a preview is visible.
 */
export function piLikeCompact(handlers, ctx, preparation) {
	const writes = [];
	ctx.compact = (options) => {
		(async () => {
			try {
				const result = await runCompact(handlers, ctx, preparation);
				if (result?.cancel) throw new Error("Compaction cancelled");
				writes.push(result?.compaction ?? { default: true });
				options?.onComplete?.(result?.compaction);
			} catch (error) {
				if (/cancelled/u.test(error.message)) {
					options?.onError?.(error);
					return;
				}
				writes.push({ default: true, afterError: error.message });
				options?.onComplete?.({});
			}
		})();
	};
	return { writes };
}

export const results = [];

export function check(name, ok, detail = "") {
	results.push({ name, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

export function report() {
	const failed = results.filter((result) => !result.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length > 0) {
		console.log("\nFAILURES:");
		for (const failure of failed) console.log(" -", failure.name, "|", failure.detail);
		process.exitCode = 1;
	}
	return failed.length;
}
