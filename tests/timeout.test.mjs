// A provider that stops answering must not hold the compaction open. These
// cases use a promise that never settles on purpose: the deadline has to win by
// racing, not by asking the transport to abort.

import { check, ctxFor, loadExt, prep, report, runCompact, u } from "./harness.mjs";

const setEnv = (name, value) => {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
};

const never = () => new Promise(() => {});
const slow = (ms, value) => () => new Promise((resolve) => setTimeout(() => resolve(value), ms));

const scored = (score) => ({
	stopReason: "stop",
	answers: {
		value: { type: "score", score },
		role: { type: "choice", probabilities: { state: 0.9 } },
	},
});

// T1: every call hangs. The hook must give up and let pi summarize.
{
	setEnv("PI_COMPACT_TIMEOUT", "60");
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ classifyImpl: never });
	const started = Date.now();
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [u("KEEP THIS", 1)] }));
	const elapsed = Date.now() - started;
	check("T1 a hung provider does not hang compaction", result === undefined, `returned in ${elapsed}ms`);
	check("T1b and it gives up promptly", elapsed < 3000, `${elapsed}ms`);
	setEnv("PI_COMPACT_TIMEOUT", undefined);
}

// T2: one span answers, one hangs. The one that answered is kept.
{
	setEnv("PI_COMPACT_TIMEOUT", "80");
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({
		classifyImpl: (span) => (span.includes("ANSWERS") ? Promise.resolve(scored(2.9)) : never()),
	});
	const result = await runCompact(
		handlers,
		ctx,
		prep({ messagesToSummarize: [u("ANSWERS", 1), u("HANGS FOREVER", 2)] }),
	);
	const summary = result?.compaction.summary ?? "";
	check("T2 a timed-out span is dropped alone", summary.includes("ANSWERS") && !summary.includes("HANGS"), summary.slice(0, 60));
	check("T2b the survivor is still classified", result?.compaction.details?.classifier?.kept?.length === 1, String(result?.compaction.details?.classifier?.kept?.length));
	setEnv("PI_COMPACT_TIMEOUT", undefined);
}

// T3: the deadline is configurable, and 0 disables it.
{
	setEnv("PI_COMPACT_TIMEOUT", "0");
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ classifyImpl: slow(120, scored(2.7)) });
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [u("PATIENT", 1)] }));
	check("T3 PI_COMPACT_TIMEOUT=0 waits as long as it takes", result?.compaction.summary?.includes("PATIENT") === true, String(result?.compaction.summary?.length));
	setEnv("PI_COMPACT_TIMEOUT", undefined);
}

// T4: a user abort still wins immediately, deadline or not.
{
	setEnv("PI_COMPACT_TIMEOUT", "5000");
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ classifyImpl: never });
	const controller = new AbortController();
	const started = Date.now();
	const pending = runCompact(handlers, ctx, prep({ messagesToSummarize: [u("ABORT ME", 1)] }), { signal: controller.signal });
	setTimeout(() => controller.abort(), 50);
	const result = await pending;
	const elapsed = Date.now() - started;
	check("T4 an abort wins over the deadline", result === undefined && elapsed < 1000, `${elapsed}ms`);
	setEnv("PI_COMPACT_TIMEOUT", undefined);
}

// T5: the polish completion has its own, longer deadline.
{
	setEnv("PI_COMPACT_MODE", "polished");
	setEnv("PI_COMPACT_POLISH_TIMEOUT", "50");
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ polisher: slow(200, { content: [{ type: "text", text: "POLISHED" }] }) });
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [u("SLOW POLISH", 1)] }));
	const summary = result?.compaction.summary ?? "";
	check("T5 a slow polish falls back to the extractive summary", summary.includes("selected)") && !summary.startsWith("POLISHED"), summary.slice(0, 40));
	setEnv("PI_COMPACT_POLISH_TIMEOUT", undefined);
	setEnv("PI_COMPACT_MODE", undefined);
}

// T6: and it is not bound by the classifier's deadline.
{
	setEnv("PI_COMPACT_MODE", "polished");
	setEnv("PI_COMPACT_TIMEOUT", "40");
	setEnv("PI_COMPACT_POLISH_TIMEOUT", "5000");
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ polisher: slow(120, { content: [{ type: "text", text: "POLISHED" }] }) });
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [u("PATIENT POLISH", 1)] }));
	check("T6 the classifier deadline does not cut the polish call", (result?.compaction.summary ?? "").startsWith("POLISHED"), (result?.compaction.summary ?? "").slice(0, 40));
	setEnv("PI_COMPACT_POLISH_TIMEOUT", undefined);
	setEnv("PI_COMPACT_TIMEOUT", undefined);
	setEnv("PI_COMPACT_MODE", undefined);
}

report();
