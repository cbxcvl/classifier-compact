// Mode-dependent behaviour. Run once per PI_COMPACT_MODE (see run.sh):
// the module reads the mode at import time.

import { loadExt, ctxFor, prep, runCompact, u, check, report } from "./harness.mjs";

const MODE = process.env.PI_COMPACT_MODE ?? "extractive";

if (MODE === "polished") {
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({});
		ctx.modelRegistry.complete = async () => ({
			content: [
				{ type: "thinking", thinking: "ignored" },
				{ type: "text", text: "POLISHED" },
			],
		});
		const result = await runCompact(handlers, ctx);
		check("P1 polish output used", result.compaction.summary.startsWith("POLISHED"), result.compaction.summary.slice(0, 30));
		check("P1b details still come from the classifier", result.compaction.details?.classifier?.mode === "polished");
	}
	{
		const { handlers } = await loadExt();
		const { ctx, state } = ctxFor({});
		ctx.modelRegistry.complete = async () => {
			throw new Error("429");
		};
		const result = await runCompact(handlers, ctx);
		check("P2 polish error -> extractive fallback", result.compaction.summary.includes("-selected)"));
		check("P2b and the user is told why", state.notes.some((note) => note.includes("polish failed")), JSON.stringify(state.notes));
	}
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({});
		ctx.modelRegistry.complete = async () => ({ content: [{ type: "text", text: "   " }] });
		const result = await runCompact(handlers, ctx);
		check("P3 empty polish -> extractive fallback", result.compaction.summary.includes("-selected)"));
	}
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({});
		ctx.modelRegistry.find = () => undefined;
		let called = 0;
		ctx.modelRegistry.complete = async () => {
			called++;
			return { content: [] };
		};
		const result = await runCompact(handlers, ctx);
		check("P4 polish model missing -> no call, fallback", called === 0 && result.compaction.summary.includes("-selected)"));
	}
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({});
		let prompt = "";
		ctx.modelRegistry.complete = async (_model, request) => {
			prompt = request.messages[0].content[0].text;
			return { content: [{ type: "text", text: "OK" }] };
		};
		await runCompact(handlers, ctx, prep(), { customInstructions: "focus on the exploit" });
		check("P5 customInstructions reach the polish prompt", prompt.includes("focus on the exploit"));
	}
}

if (MODE === "off") {
	const { handlers, commands } = await loadExt();
	check("O1 no hooks registered", Object.keys(handlers).length === 0, JSON.stringify(Object.keys(handlers)));
	check("O2 command still registered", commands["classify-compact"] !== undefined);

	const { ctx } = ctxFor({ mode: "tui" });
	let editorOpened = 0;
	ctx.ui.editor = async () => {
		editorOpened++;
		return "X";
	};
	let compacts = 0;
	ctx.compact = (options) => {
		compacts++;
		options?.onComplete?.({});
	};
	await commands["classify-compact"].handler("", ctx);
	check(
		"O3 MODE=off: one plain compaction, editor never opens",
		compacts === 1 && editorOpened === 0,
		`compacts ${compacts}, editor ${editorOpened}`,
	);
}

if (MODE !== "off") {
	// Aborting mid-flight must settle, not reject.
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({
		classifyImpl: async (_span, context) => {
			await new Promise((resolve) => setTimeout(resolve, 40));
			return {
				stopReason: "stop",
				answers: { value: { type: "score", score: 2.5 }, role: { type: "choice", probabilities: { state: 1 } } },
			};
		},
	});
	const controller = new AbortController();
	const messages = Array.from({ length: 12 }, (_, index) => u(`turn-${index}`, 1000 + index));
	const pending = runCompact(handlers, ctx, prep({ messagesToSummarize: messages }), { signal: controller.signal });
	setTimeout(() => controller.abort(), 60);
	let threw = null;
	let result;
	try {
		result = await pending;
	} catch (error) {
		threw = error.message;
	}
	check("X1 abort mid-flight -> no throw", threw === null, threw ?? "");
	check("X1b abort mid-flight -> falls back", result === undefined);
	await new Promise((resolve) => setTimeout(resolve, 200));

	// A turn with no content must not cost a classifier call.
	const whitespace = await loadExt();
	const second = ctxFor({});
	await runCompact(
		whitespace.handlers,
		second.ctx,
		prep({ messagesToSummarize: [u("   ", 1), u("real goal", 2)] }),
	);
	check("X2 whitespace-only turn skipped", second.state.calls === 1, `calls: ${second.state.calls}`);
}

report();
