// Selection must not summarize a long session into a handful of spans from its
// last hour. The first pass takes the best span of each time window; the second
// spends what is left by score. A short session must behave exactly as before.

import { check, ctxFor, loadExt, prep, report, runCompact, u } from "./harness.mjs";

const HOUR = 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 8, 0, 0, 0);
const at = (hours) => START + hours * HOUR;

const setEnv = (name, value) => {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
};

// The classifier receives the serialized span, so match by containment.
const scoresBySpan = (table) => (span) => {
	const hit = Object.entries(table).find(([marker]) => span.includes(marker));
	const score = hit ? hit[1] : 0;
	return {
		stopReason: "stop",
		answers: {
			value: { type: "score", score },
			role: { type: "choice", probabilities: { state: 0.9 } },
		},
	};
};

// The shape that loses the timeline: ten spans in the final window that outscore
// one span from the middle of the session. The budget buys three spans.
const body = (label) => `${label} ${"x".repeat(170)}`;
const late = Array.from({ length: 10 }, (_unused, index) => `LATE-${index + 1}`);
const messages = [
	u(body("GOAL"), at(0)),
	u(body("MIDDLE"), at(10)),
	...late.map((label, index) => u(body(label), at(20) + index * 1000)),
];
const table = { GOAL: 2.8, MIDDLE: 2.5, ...Object.fromEntries(late.map((label) => [label, 2.9])) };

const budget = { PI_COMPACT_BUDGET: "600", PI_COMPACT_SPAN_CHARS: "400" };
const applyEnv = (values) => {
	for (const [name, value] of Object.entries(values)) setEnv(`PI_COMPACT_${name.replace("PI_COMPACT_", "")}`, value);
};

const compact = async (table_, preparation = prep({ messagesToSummarize: messages })) => {
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ classifyImpl: scoresBySpan(table_) });
	const result = await runCompact(handlers, ctx, preparation);
	return { summary: result?.compaction.summary ?? "", details: result?.compaction.details?.classifier };
};

// C1: with the spread, the middle of the session survives the loud final window.
{
	applyEnv({ ...budget, COVERAGE: "8" });
	const { summary, details } = await compact(table);
	check("C1 a middle-of-session span survives a loud final window", summary.includes("MIDDLE"), details?.coverage ? JSON.stringify(details.coverage) : "no details");
	check("C1b the loud window is still represented", summary.includes("LATE-"));
	check("C1c details report several windows", (details?.coverage?.windows ?? 0) >= 3, JSON.stringify(details?.coverage));
	applyEnv({ COVERAGE: undefined, PI_COMPACT_BUDGET: undefined, PI_COMPACT_SPAN_CHARS: undefined });
}

// C2: off is the plain ranking — the middle loses to the loud window.
{
	applyEnv({ ...budget, COVERAGE: "0" });
	const { summary, details } = await compact(table);
	check("C2 PI_COMPACT_COVERAGE=0 restores the loud-window-only summary", !summary.includes("MIDDLE"), summary.slice(0, 60));
	check("C2b coverage is reported as a single window", details?.coverage?.buckets === 1, JSON.stringify(details?.coverage));
	applyEnv({ COVERAGE: undefined, PI_COMPACT_BUDGET: undefined, PI_COMPACT_SPAN_CHARS: undefined });
}

// C3: a short session is not spread — a window would be noise, not meaning.
{
	applyEnv({ ...budget, COVERAGE: "8" });
	const short = messages.map((message, index) => ({ ...message, timestamp: START + index * 1000 }));
	const { summary, details } = await compact(table, prep({ messagesToSummarize: short }));
	check("C3 a sub-90-minute session keeps the plain ranking", details?.coverage?.buckets === 1, JSON.stringify(details?.coverage));
	check("C3b and therefore drops the middle span, exactly as before", !summary.includes("MIDDLE"));
	applyEnv({ COVERAGE: undefined, PI_COMPACT_BUDGET: undefined, PI_COMPACT_SPAN_CHARS: undefined });
}

// C4: the spread never promotes a span below the floor.
{
	applyEnv({ ...budget, COVERAGE: "8" });
	const { summary } = await compact({ ...table, MIDDLE: 0.2 });
	check("C4 noise in an empty window stays out", !summary.includes("MIDDLE"), String(summary.length));
	applyEnv({ COVERAGE: undefined, PI_COMPACT_BUDGET: undefined, PI_COMPACT_SPAN_CHARS: undefined });
}

report();
