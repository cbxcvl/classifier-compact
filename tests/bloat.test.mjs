// Regression tests for the three defects a real 2-round compact exposed:
//
//   1. the previous summary was copied whole, so summaries nested and grew
//      (157k tokens -> 6k, then 205k -> 23k instead of shrinking again);
//   2. the budget only governed new spans, so "60000 chars" produced 93122;
//   3. obsolete instructions and bearer tokens survived every round verbatim.
//
// Each case here corresponds to a number measured on a real session file.

import { check, ctxFor, loadExt, prep, report, runCompact, u, a } from "./harness.mjs";

const size = (chars) => "x".repeat(chars);

/** Scores by marker so call order never matters: DROP is noise, anything else is essential. */
function markerClassifier(seen, { keep = 2.9, drop = 0.2 } = {}) {
	return async (span) => {
		seen.push(span);
		const score = /DROP/.test(span) ? drop : keep;
		return {
			stopReason: "stop",
			answers: { value: { type: "score", score }, role: { type: "choice", probabilities: { state: 1 } } },
		};
	};
}

const section = (hhmm, score, marker, chars = 300) =>
	`### [${hhmm}] ${score}\n[User]: ${marker}\n[Assistant]: ${size(chars)}`;
const earlierSummary = (sections) =>
	[
		"## Compacted history (Drex-selected)",
		"",
		"_3 span(s) kept verbatim by Drex (nace/drex-latest), in chronological order. Content below is quoted from the transcript, not paraphrased._",
		"",
		"## Selected excerpts",
		"",
		sections.join("\n\n"),
	].join("\n");

const kept = (result) => result.compaction.details.classifier.kept;
const keptChars = (result) => kept(result).reduce((sum, entry) => sum + entry.chars, 0);

// ---- Z1: an earlier summary is folded in, never nested ----
{
	const { handlers } = await loadExt();
	const seen = [];
	const { ctx } = ctxFor({ classifyImpl: markerClassifier(seen) });
	const result = await runCompact(
		handlers,
		ctx,
		prep({
			messagesToSummarize: [u("KEEP the new goal", 100), a("ok", 101)],
			previousSummary: earlierSummary([
				section("21:33", "1.66/3", "KEEP old goal"),
				section("21:38", "0.30/3", "DROP obsolete /jev-compact instruction"),
			]),
		}),
	);
	const summary = result.compaction.summary;
	check("Z1 one summary header, not a matryoshka", summary.split("## Compacted history").length === 2);
	check("Z1b no 'Previous summary' section survives", !summary.includes("## Previous summary"));
	check("Z1c the old 'kept verbatim' note is stripped", !summary.includes("span(s) kept verbatim"));
	check("Z1d earlier content is preserved when it scores", summary.includes("KEEP old goal"));
	check("Z1e superseded content is dropped", !summary.includes("/jev-compact"), "checked for /jev-compact");
	check("Z1f both earlier and new spans were classified", seen.length === 3, `calls: ${seen.length}`);
	check(
		"Z1g excerpts from an earlier summary are labelled",
		summary.includes("(from an earlier summary)"),
	);
	check("Z1h details record where each span came from", kept(result).some((entry) => entry.origin === "previous"));
}

// ---- Z2: the budget covers everything, not just the new spans ----
{
	const { handlers } = await loadExt();
	const seen = [];
	const { ctx } = ctxFor({ classifyImpl: markerClassifier(seen) });
	// Six spans that all deserve keeping, clipped to ~11952 chars each: 71712 of
	// content against a 60000 budget. Only the budget can decide what goes.
	const result = await runCompact(
		handlers,
		ctx,
		prep({
			previousSummary: earlierSummary([
				section("20:00", "2.9/3", "KEEP prior one", 13000),
				section("20:10", "2.9/3", "KEEP prior two", 13000),
			]),
			messagesToSummarize: [
				u(`KEEP one ${size(13000)}`, 1000),
				u(`KEEP two ${size(13000)}`, 1001),
				u(`KEEP three ${size(13000)}`, 1002),
				u(`KEEP four ${size(13000)}`, 1003),
			],
		}),
	);
	const span = kept(result)[0].chars;
	check("Z2 total emitted verbatim stays inside the budget", keptChars(result) <= 60000, `${keptChars(result)} chars`);
	check("Z2b the budget, not the floor, decided what went", kept(result).length === 5, `kept ${kept(result).length}`);
	check(
		"Z2c one more span would have broken the budget",
		keptChars(result) + span > 60000,
		`${keptChars(result)} + ${span} chars`,
	);
}

// ---- Z3: fresh history outranks second-hand spans at equal score ----
{
	const { handlers } = await loadExt();
	const seen = [];
	const { ctx } = ctxFor({ classifyImpl: markerClassifier(seen) });
	const result = await runCompact(
		handlers,
		ctx,
		prep({
			previousSummary: earlierSummary([
				section("20:00", "2.9/3", "KEEP prior one", 13000),
				section("20:10", "2.9/3", "KEEP prior two", 13000),
			]),
			// A 12k split-turn prefix reserves 12k of the 60k budget, so only four
			// 12k spans fit out of five candidates.
			turnPrefixMessages: [a(`prefix ${size(13000)}`, 500)],
			messagesToSummarize: [
				u(`KEEP a ${size(13000)}`, 1000),
				u(`KEEP b ${size(13000)}`, 1001),
				u(`KEEP c ${size(13000)}`, 1002),
			],
		}),
	);
	const origins = kept(result).map((entry) => entry.origin);
	check(
		"Z3 tight budget prefers fresh history over earlier summaries",
		origins.filter((origin) => origin === "history").length === 3 &&
			origins.filter((origin) => origin === "previous").length === 1,
		origins.join(","),
	);
	check("Z3b the turn prefix still reserved its own space", result.compaction.summary.includes("Turn context (split turn)"));
}

// ---- Z4: a summary with no section headers arrives whole ----
{
	const { handlers } = await loadExt();
	const seen = [];
	const { ctx } = ctxFor({ classifyImpl: markerClassifier(seen) });
	const result = await runCompact(
		handlers,
		ctx,
		prep({
			messagesToSummarize: [u("KEEP the goal", 100), a("ok", 101)],
			previousSummary: "Goal\nFix the CTF box. Constraint: never retry psexec.",
		}),
	);
	check("Z4 headerless summary is kept as one span", result.compaction.summary.includes("never retry psexec"));
	check("Z4b and it still competes for the budget", seen.length === 2, `calls: ${seen.length}`);
}

// ---- Z5: bearer tokens are masked, passwords are not ----
{
	const { handlers } = await loadExt();
	const seen = [];
	const { ctx } = ctxFor({ classifyImpl: markerClassifier(seen) });
	const raw = "nace_sk_TESTONLYNOTAREALKEY000000000000000000";
	const result = await runCompact(
		handlers,
		ctx,
		prep({
			messagesToSummarize: [
				u(`KEEP key ${raw} for the API`, 100),
				a("KEEP smb creds analyst:Hunter2! for the backups share", 101),
			],
		}),
	);
	const summary = result.compaction.summary;
	check("Z5 the raw token never reaches the summary", !summary.includes(raw));
	check("Z5b a recognizable prefix and suffix remain", summary.includes("nace_s…0000"),
		summary.match(/nace_s.{0,3}[A-Za-z0-9]{4}/)?.[0] ?? "no mask found");
	check("Z5c the raw token never reaches the classifier", seen.every((span) => !span.includes(raw)));
	check("Z5d account passwords are deliberately preserved", summary.includes("analyst:Hunter2!"));

	// Idempotent: masking an already masked summary must not mangle it.
	const again = await runCompact(
		handlers,
		ctx,
		prep({
			messagesToSummarize: [u("KEEP goal", 200)],
			previousSummary: earlierSummary([section("20:00", "2.9/3", `KEEP prior ${raw}`)]),
		}),
	);
	check("Z5e masking is stable across rounds", again.compaction.summary.includes("nace_s…0000"));
}

// ---- Z6: file lists cannot eat the summary ----
{
	const { handlers } = await loadExt();
	const files = Array.from({ length: 300 }, (_, index) => `/home/dev/project/internal/very/deep/path/file-${index}.ts`);
	const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
	const result = await runCompact(
		handlers,
		ctx,
		prep({
			messagesToSummarize: [u("KEEP the goal", 100), a("ok", 101)],
			fileOps: { read: new Set(files), written: new Set(), edited: new Set() },
		}),
	);
	const summary = result.compaction.summary;
	const list = summary.slice(summary.indexOf("<read-files>"), summary.indexOf("</read-files>"));
	check("Z6 a huge read list is capped", list.length < 4100, `${list.length} chars`);
	check("Z6b the cap is visible", /… \+\d+ more/u.test(list), list.split("\n").pop() ?? "");
}

// ---- Z7: a summary this build wrote round-trips without growing ----
// The two bugs the chain experiment found: our own "(from an earlier summary)"
// suffix made the section split fail (one huge span, silently clipped), and our
// own "_N span(s) selected by…_" note was not recognized, so each round added it
// back as a new span. Both cost ~171 chars per round in production.
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
	const first = await runCompact(
		handlers,
		ctx,
		prep({
			messagesToSummarize: [u("KEEP the goal", 100), a("ok", 101)],
			previousSummary: earlierSummary([
				section("20:00", "2.9/3", "KEEP one"),
				section("20:10", "2.9/3", "KEEP two"),
				section("20:20", "2.9/3", "KEEP three"),
			]),
		}),
	);

	let summary = first.compaction.summary;
	const sizes = [summary.length];
	const spans = [kept(first).length];
	for (let round = 0; round < 3; round += 1) {
		const next = await runCompact(handlers, ctx, prep({ messagesToSummarize: [], previousSummary: summary }));
		summary = next.compaction.summary;
		sizes.push(summary.length);
		spans.push(kept(next).length);
	}

	// The first hop adds 26 chars once: a fresh span becomes second-hand and gains
	// the " (from an earlier summary)" suffix. Every hop after that is identical.
	check("Z7 a written summary reaches a fixed point", sizes.slice(1).every((chars) => chars === sizes[1]), sizes.join(" -> "));
	check("Z7b and its sections do not multiply", spans.slice(1).every((count) => count === spans[1]), spans.join(" -> "));
	check("Z7c one header survives every round", summary.split("## Compacted history").length === 2);
	check(
		"Z7d our own note is emitted once, never re-imported",
		(summary.match(/_\d+ span\(s\) selected by/gu) ?? []).length === 1,
		`${(summary.match(/_\d+ span\(s\) selected by/gu) ?? []).length} notes`,
	);
}

// ---- Z8: a header glued to a clipped line is still our marker ----
{
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
	const clipped = `[Assistant]: ${size(200)}… [trimmed] …## Compacted history (Jev-selected)\n\norphan body`;
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [], previousSummary: clipped }));
	check("Z8 a header glued mid-line is stripped", !result.compaction.summary.includes("Jev-selected"));
	check("Z8b the orphaned body below it still arrives", result.compaction.summary.includes("orphan body"));
}


// ---- Z9: a file body that is on disk is not quoted ----
// The live summary spent 41% of its budget on `write(content="…")` payloads for
// files it also listed in <modified-files>: bytes one `read` restores.
{
	const FILE = "/home/dev/project/tests/bloat.test.mjs";
	const toolCall = (name, args, timestamp) => ({
		role: "assistant",
		content: [{ type: "toolCall", name, arguments: args }],
		timestamp,
	});
	const ops = (written) => ({ read: new Set(), written: new Set(written), edited: new Set() });
	const marker = /«(\d+) chars of (\S+) omitted: on disk, read it»/u;

	// Z9: the payload is dropped and the marker says what and how much.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const result = await runCompact(
			handlers,
			ctx,
			prep({
				messagesToSummarize: [u("KEEP the goal", 100), toolCall("write", { path: FILE, content: `BODYMARK ${size(3000)}` }, 101)],
				fileOps: ops([FILE]),
			}),
		);
		const summary = result.compaction.summary;
		check("Z9 a written file body is not quoted", !summary.includes("BODYMARK"), summary.includes("BODYMARK") ? "body survived" : "body dropped");
		const hit = summary.match(marker);
		check("Z9b the drop is visible and quantified", hit !== null, hit?.[0] ?? summary.slice(0, 120));
		check("Z9c the path that was dropped is named", hit?.[2] === FILE, hit?.[2] ?? "");
	}

	// Z9d: a path not known to be on disk keeps its body: only fileOps decides.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const result = await runCompact(
			handlers,
			ctx,
			prep({
				messagesToSummarize: [u("KEEP the goal", 100), toolCall("write", { path: "/tmp/unknown.txt", content: `BODYMARK ${size(3000)}` }, 101)],
				fileOps: ops([FILE]),
			}),
		);
		check("Z9d an unknown path keeps its payload", result.compaction.summary.includes("BODYMARK"));
	}

	// Z9e: a small edit is the decision itself, not regenerable bulk.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const result = await runCompact(
			handlers,
			ctx,
			prep({
				messagesToSummarize: [u("KEEP the goal", 100), toolCall("write", { path: FILE, content: `BODYMARK ${size(200)}` }, 101)],
				fileOps: ops([FILE]),
			}),
		);
		check("Z9e a payload under the threshold stays verbatim", result.compaction.summary.includes("BODYMARK"));
	}

	// Z9f: argument order is not ours to assume — the model writes content first.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const result = await runCompact(
			handlers,
			ctx,
			prep({
				messagesToSummarize: [u("KEEP the goal", 100), toolCall("write", { content: `BODYMARK ${size(3000)}`, path: FILE }, 101)],
				fileOps: ops([FILE]),
			}),
		);
		check("Z9f content-before-path is trimmed too", !result.compaction.summary.includes("BODYMARK"));
	}

	// Z9g: earlier rounds' payloads are recognised from the file list they carry.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const previousSummary = [
			"## Compacted history (Drex-selected)",
			"",
			"_1 span(s) selected by Drex (nace/drex-latest), in chronological order. Content below is quoted verbatim, not paraphrased._",
			"",
			"## Selected excerpts",
			"",
			`### [20:00] 2.90/3`,
			`[Assistant tool calls]: write(content="BODYMARK ${size(3000)}", path="${FILE}")`,
			"",
			`<modified-files>\n${FILE}\n</modified-files>`,
		].join("\n\n");
		const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [], previousSummary }));
		check("Z9g a payload listed in the previous summary is trimmed", !result.compaction.summary.includes("BODYMARK"));
	}

	// Z9h: an escaped quote does not end the payload early, and the next call still trims.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const quoted = { role: "assistant", content: [
			{ type: "toolCall", name: "write", arguments: { path: "/tmp/unknown.txt", content: `var a = "b"; ${size(700)}` } },
			{ type: "toolCall", name: "write", arguments: { path: FILE, content: `BODYMARK ${size(2000)}` } },
		], timestamp: 102 };
		const result = await runCompact(
			handlers,
			ctx,
			prep({ messagesToSummarize: [u("KEEP the goal", 100), quoted], fileOps: ops([FILE]) }),
		);
		const summary = result.compaction.summary;
		check("Z9h an escaped quote does not truncate the scan", summary.includes("var a = "), summary.includes("var a = ") ? "unknown payload intact" : "unknown payload vanished");
		check("Z9i and the next call in the same turn is still trimmed", !summary.includes("BODYMARK"));
	}


	// Z9k: a payload our own clip cut in half carries no path, and no value either.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const clipped = `[Assistant tool calls]: write(content="BODYMARK ${size(30000)}`;
		const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [], previousSummary: clipped }));
		const summary = result.compaction.summary;
		check("Z9k a clipped payload is dropped", !summary.includes("BODYMARK"), summary.slice(-160));
		check("Z9l and the marker does not claim to know the path", summary.includes("clipped file write"), summary.slice(-160));
	}


	// Z9m: a heredoc echoing a write call is code, not a file body.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const path = "/home/dev/project/tests/bloat.test.mjs";
		const heredoc = `[Assistant tool calls]: bash(command="cat > /tmp/t.mjs <<'EOF'\nwrite(path=\\"${path}\\", content=\\"CODEBODY ${size(4000)}\\")\nEOF")`;
		const result = await runCompact(
			handlers,
			ctx,
			prep({ messagesToSummarize: [], previousSummary: heredoc, fileOps: ops([path]) }),
		);
		check("Z9m a heredoc is not mistaken for a file body", result.compaction.summary.includes("CODEBODY"), result.compaction.summary.slice(-120));
	}


	// Z9n: the drop is countable without regexing the summary.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const result = await runCompact(
			handlers,
			ctx,
			prep({
				messagesToSummarize: [
					toolCall("write", { path: FILE, content: `BIG ${size(3000)}` }, 101),
					toolCall("write", { path: FILE, content: `SMALL ${size(3000)}` }, 102),
				],
				fileOps: ops([FILE]),
			}),
		);
		const stats = result.compaction.details?.classifier?.payload;
		check("Z9n details count the drops", stats?.dropped === 2, JSON.stringify(stats));
		check("Z9n2 and how many characters they saved", stats?.chars >= 6000, JSON.stringify(stats));
	}

	// Z9j: the budget freed is spent, not saved — that is the point.
	{
		const { handlers } = await loadExt();
		const { ctx } = ctxFor({ classifyImpl: markerClassifier([]) });
		const messages = [u("KEEP the goal", 100), toolCall("write", { path: FILE, content: `BODYMARK ${size(9000)}` }, 101)];
		const untrimmed = await runCompact(handlers, ctx, prep({ messagesToSummarize: messages }));
		const trimmed = await runCompact(handlers, ctx, prep({ messagesToSummarize: messages, fileOps: ops([FILE]) }));
		check(
			"Z9j trimming returns the budget to the summary",
			trimmed.compaction.summary.length < untrimmed.compaction.summary.length - 8000,
			`${untrimmed.compaction.summary.length} -> ${trimmed.compaction.summary.length}`,
		);
	}
}

report();
