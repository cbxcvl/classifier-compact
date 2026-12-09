// Selection core: span building, classifier failures, budget, degenerate input.

import { loadExt, ctxFor, prep, runCompact, u, a, check, report } from "./harness.mjs";

// ---- A1: the classifier rejects (network, 429, 500) ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({
		classifyImpl: async () => {
			throw new Error("ECONNRESET");
		},
	});
	let threw = null;
	let result;
	try {
		result = await runCompact(handlers, ctx);
	} catch (error) {
		threw = error.message;
	}
	check("A1 classify throws -> handler must not throw", threw === null, threw ?? "");
	check("A1b falls back (undefined)", result === undefined);
}

// ---- A2: every span comes back as an error result ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ classifyImpl: async () => ({ stopReason: "error", errorMessage: "500" }) });
	check("A2 all spans errored -> undefined", (await runCompact(handlers, ctx)) === undefined);
}

// ---- A3: stopReason "stop" without answers ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ classifyImpl: async () => ({ stopReason: "stop" }) });
	let threw = null;
	let result;
	try {
		result = await runCompact(handlers, ctx);
	} catch (error) {
		threw = error.message;
	}
	check("A3 answers missing -> no throw", threw === null, threw ?? "");
	check("A3b -> undefined", result === undefined);
}

// ---- A4: NaN score ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ scores: [Number.NaN, Number.NaN] });
	let threw = null;
	let result;
	try {
		result = await runCompact(handlers, ctx);
	} catch (error) {
		threw = error.message;
	}
	check("A4 NaN score -> no throw", threw === null, threw ?? "");
	check("A4b NaN score never reaches the summary", !/NaN/u.test(result?.compaction?.summary ?? ""), "");
}

// ---- A5: out-of-range scores get clamped ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ scores: [-5, 9] });
	const result = await runCompact(handlers, ctx);
	const kept = result?.compaction?.details?.classifier?.kept ?? [];
	check(
		"A5 out-of-range scores clamped to 0..3",
		kept.every((entry) => entry.score >= 0 && entry.score <= 3),
		JSON.stringify(kept.map((entry) => entry.score)),
	);
}

// ---- A6: role answer missing ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({
		classifyImpl: async () => ({ stopReason: "stop", answers: { value: { type: "score", score: 3 } } }),
	});
	const kept = (await runCompact(handlers, ctx))?.compaction?.details?.classifier?.kept ?? [];
	check(
		"A6 role missing -> default, no crash",
		kept.length > 0 && kept.every((entry) => entry.role === "state"),
		JSON.stringify(kept),
	);
}

// ---- A7: the signal is already aborted ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	const controller = new AbortController();
	controller.abort();
	let threw = null;
	let result;
	try {
		result = await runCompact(handlers, ctx, prep(), { signal: controller.signal });
	} catch (error) {
		threw = error.message;
	}
	check("A7 aborted signal -> no throw", threw === null, threw ?? "");
	check("A7b aborted -> undefined (falls back)", result === undefined);
}

// ---- A8: more turns than the span cap ----
{
	const { handlers } = await loadExt();
	const { ctx, state } = ctxFor({});
	const messages = Array.from({ length: 100 }, (_, index) => u(`turn-${index}`, 1000 + index));
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: messages }));
	check("A8 span cap = 60", state.calls === 60, `calls: ${state.calls}`);
	check("A8b keeps the newest turn", result.compaction.summary.includes("turn-99"));
	check("A8c drops the oldest turn", !result.compaction.summary.includes("turn-0\n"));
}

// ---- A9: no user turns at all ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [a("assistant only", 1)] }));
	check("A9 assistant-only history still compacts", result !== undefined);
}

// ---- A10: nothing to compact ----
{
	const { handlers } = await loadExt();
	const { ctx, state } = ctxFor({});
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [] }));
	check("A10 empty history -> undefined, zero classify", result === undefined && state.calls === 0);
}

// ---- A11: identical spans ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	const result = await runCompact(
		handlers,
		ctx,
		prep({ messagesToSummarize: [u("same thing", 1), u("same thing", 2)] }),
	);
	const kept = result.compaction.details.classifier.kept.length;
	check("A11 duplicate spans deduped", kept === 1, `kept ${kept}`);
}

// ---- B1: preparation.fileOps missing ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	let threw = null;
	let result;
	try {
		result = await runCompact(handlers, ctx, prep({ fileOps: undefined }));
	} catch (error) {
		threw = error.message;
	}
	check("B1 fileOps undefined -> no throw", threw === null, threw ?? "");
	check("B1b still returns a compaction", result?.compaction !== undefined);
}

// ---- B2: details must survive JSON.stringify (pi writes them to the session file) ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	const result = await runCompact(
		handlers,
		ctx,
		prep({ fileOps: { read: new Set(["a.txt"]), written: new Set(["b.go"]), edited: new Set(["c.ts"]) } }),
	);
	let json;
	try {
		json = JSON.stringify(result.compaction.details);
	} catch (error) {
		json = `THROW ${error.message}`;
	}
	check("B2 details serializable", !json.startsWith("THROW"), json.slice(0, 100));
	check("B2b no Set leaked", !json.includes('"readFiles":{}'), json.slice(0, 140));
}

// ---- B3: previous summary, split-turn prefix, pass-through fields ----
{
	const { handlers } = await loadExt();
	const { ctx, state } = ctxFor({});
	const result = await runCompact(
		handlers,
		ctx,
		prep({ previousSummary: "EARLIER-SUMMARY", turnPrefixMessages: [a("middle of the turn", 3)] }),
	);
	// An earlier summary is folded in as candidate spans, not copied: it competes
	// with fresh history under the same classifier and the same budget.
	check("B3 previousSummary content survives selection", result.compaction.summary.includes("EARLIER-SUMMARY"));
	check(
		"B3b turn-prefix kept as its own section",
		result.compaction.summary.includes("Turn context (split turn)") &&
			result.compaction.summary.includes("middle of the turn"),
	);
	check("B3c previous + history spans are both classified", state.calls === 2, `calls: ${state.calls}`);
	check(
		"B3e no second summary nesting inside the new one",
		result.compaction.summary.split("## Compacted history").length === 2,
		`headers: ${result.compaction.summary.split("## Compacted history").length - 1}`,
	);
	check(
		"B3d tokensBefore/firstKeptEntryId passed through",
		result.compaction.tokensBefore === 157496 && result.compaction.firstKeptEntryId === "first-kept",
	);
}

// ---- D1: the command outside a TUI ----
{
	const { commands } = await loadExt();
	const { ctx } = ctxFor({ mode: "json" });
	let compacts = 0;
	ctx.compact = (options) => {
		compacts++;
		options?.onComplete?.({});
	};
	await commands["classify-compact"].handler("", ctx);
	check("D1 non-TUI runs one plain compaction", compacts === 1, `compacts: ${compacts}`);
}

report();
