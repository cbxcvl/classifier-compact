// Hook contract, preview state machine, and scoring edge cases.

import { loadExt, ctxFor, prep, runCompact, piLikeCompact, u, a, check, report } from "./harness.mjs";

const tree = (handlers, ctx, overrides = {}) =>
	handlers.session_before_tree(
		{
			preparation: {
				targetId: "t",
				oldLeafId: "o",
				commonAncestorId: "a",
				entriesToSummarize: [u("goal", 1), a("done", 2)].map((message, index) => ({
					id: `m${index}`,
					type: "message",
					message,
					timestamp: new Date(2026, 0, 1, 12, index).toISOString(),
				})),
				userWantsSummary: true,
				...overrides,
			},
			signal: new AbortController().signal,
		},
		ctx,
	);

// ---- C: the tree hook ----
{
	const { handlers } = await loadExt();
	const { ctx, state } = ctxFor({});
	const skipped = await tree(handlers, ctx, { userWantsSummary: false });
	check("C1 userWantsSummary=false -> no summary, no classify", skipped === undefined && state.calls === 0);

	check("C2 empty entries -> undefined", (await tree(handlers, ctx, { entriesToSummarize: [] })) === undefined);

	const ok = await tree(handlers, ctx);
	check("C3 tree summary has summary + details", typeof ok?.summary?.summary === "string" && ok.summary.details?.classifier !== undefined);
}
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({
		classifyImpl: async () => {
			throw new Error("boom");
		},
	});
	let threw = null;
	let result;
	try {
		result = await tree(handlers, ctx);
	} catch (error) {
		threw = error.message;
	}
	check("C4 tree classify throws -> no throw", threw === null, threw ?? "");
	check("C4b tree falls back", result === undefined);
}

// ---- D: the preview state machine ----
{
	const { handlers, commands } = await loadExt();
	const { ctx } = ctxFor({ editor: async () => undefined });
	const { writes } = piLikeCompact(handlers, ctx, prep());
	await commands["classify-compact"].handler("", ctx);
	check("D2 editor Esc -> zero writes", writes.length === 0, `writes ${writes.length}`);
}
{
	const { handlers, commands } = await loadExt();
	const { ctx } = ctxFor({ editor: async (_title, prefill) => `${prefill}\nEDITED` });
	const { writes } = piLikeCompact(handlers, ctx, prep());
	await commands["classify-compact"].handler("", ctx);
	check("D3 editor submit -> exactly one write", writes.length === 1, `writes ${writes.length}`);
	check("D3b edit persisted", writes[0]?.summary?.includes("EDITED") === true);
	check("D3c not the default path", writes[0]?.default !== true);
}
{
	// Regression: a classifier failure during the preview must write nothing.
	const { handlers, commands } = await loadExt();
	const { ctx } = ctxFor({
		classifyImpl: async () => {
			throw new Error("ECONNRESET");
		},
	});
	const { writes } = piLikeCompact(handlers, ctx, prep());
	await commands["classify-compact"].handler("", ctx);
	check("D4 preview + classify error -> zero writes", writes.length === 0, JSON.stringify(writes));
}
{
	// Regression: nothing above the floor during the preview writes nothing either.
	const { handlers, commands } = await loadExt();
	const { ctx } = ctxFor({ scores: [0.1, 0.1] });
	const { writes } = piLikeCompact(handlers, ctx, prep());
	await commands["classify-compact"].handler("", ctx);
	check("D5 preview + all below floor -> zero writes", writes.length === 0, `writes ${writes.length}`);
}
{
	const { handlers, commands } = await loadExt();
	const { ctx } = ctxFor({});
	const { writes } = piLikeCompact(handlers, ctx, prep());
	await commands["classify-compact"].handler("", ctx);
	await commands["classify-compact"].handler("", ctx);
	check("D6 two /jev-compact in a row -> two writes", writes.length === 2, `writes ${writes.length}`);
	check("D6b no preview state leaks between runs", writes.every((write) => write.default !== true));
}

// ---- E: scoring and rendering edges ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ scores: [Number.NaN, 2.5, 2.5] });
	const result = await runCompact(
		handlers,
		ctx,
		prep({ messagesToSummarize: [u("a", 1), u("b", 2), u("c", 3)] }),
	);
	check("E1 NaN span dropped, no NaN in summary", !/NaN/u.test(result?.compaction?.summary ?? ""));
}
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ scores: [2.0, 2.0, 1.0] });
	const result = await runCompact(
		handlers,
		ctx,
		prep({ messagesToSummarize: [u("a", 1), u("b", 2), u("c", 3)] }),
	);
	check("E2 chronological order preserved", result.compaction.summary.indexOf("a") < result.compaction.summary.indexOf("b"));
	check(
		"E2b low-but-useful span kept when the history fits (noise floor)",
		result.compaction.summary.includes("c"),
	);
}
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	const huge = "X".repeat(200000);
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [u(huge, 1)] }));
	const length = result?.compaction?.summary?.length ?? 0;
	check("E3 giant span clipped to ~12k chars", length > 11000 && length < 12500, `${length} chars`);
	check("E3b clip keeps head, tail, and a marker", result.compaction.summary.includes("chars omitted"));
}
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	const timestamp = 1796765613401;
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [u("goal", timestamp)] }));
	const localHour = String(new Date(timestamp).getHours()).padStart(2, "0");
	check(
		"E4 header uses local time",
		result.compaction.summary.includes(`[${localHour}:`),
		result.compaction.summary.match(/### \[[^\]]+\]/)?.[0] ?? "",
	);
}
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	const big = (prefix) => u(`${prefix}${"Y".repeat(11950)}`, 1);
	const result = await runCompact(
		handlers,
		ctx,
		prep({ messagesToSummarize: [big("a"), big("b"), big("c"), big("d"), big("e"), big("f")] }),
	);
	const chars = result.compaction.details.classifier.kept.reduce((sum, entry) => sum + entry.chars, 0);
	check("E5 verbatim budget respected (<= 60000)", chars <= 60000, `${chars} chars`);
}

report();
