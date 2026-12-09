// Replay a real session file through the selector, so measurements come from
// the payload that actually broke rather than from a synthetic transcript.
//
//   node --experimental-strip-types tests/replay.mjs <session.jsonl> [nth]
//
// `nth` picks which compaction to replay, counting back from the last one
// (default 1). Older rounds are the interesting ones when they contained writes.
//
// It takes the last compaction entry in the file: the messages between the
// previous compaction and this one are the spans, and that earlier summary is
// the previous summary. Prints what the selector emits now, next to what the
// session file already contains.

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { classify } from "@earendil-works/pi-ai/api/typesafe-system-one";
import { loadExt } from "./harness.mjs";

const file = process.argv[2];
const nth = Number(process.argv[3] ?? "1");
if (!file) {
	console.log("usage: node --experimental-strip-types tests/replay.mjs <session.jsonl> [nth]");
	process.exit(2);
}

const PROVIDER = process.env.COMPACT_TEST_PROVIDER ?? "nace";
const MODEL = process.env.COMPACT_TEST_MODEL ?? "drex-latest";
const BASE_URL = process.env.COMPACT_TEST_BASE_URL ?? "https://console.nace.ai/v1";

function storedKey(provider) {
	try {
		return JSON.parse(readFileSync(`${homedir()}/.pi/agent/auth.json`, "utf8"))[provider]?.key;
	} catch {
		return undefined;
	}
}

const KEY = process.env.NACE_API_KEY ?? process.env.TYPESAFE_API_KEY ?? storedKey(PROVIDER);
if (!KEY) {
	console.log(`SKIP  no credential for ${PROVIDER}`);
	process.exit(0);
}

const entries = readFileSync(file, "utf8")
	.split("\n")
	.filter((line) => line.trim())
	.map((line) => JSON.parse(line));

const compactions = entries.filter((entry) => entry.type === "compaction");
if (compactions.length === 0) {
	console.log("no compaction entries in this session");
	process.exit(1);
}

const last = compactions[compactions.length - nth];
const lastIndex = entries.lastIndexOf(last);
const previous = compactions[compactions.length - nth - 1];
const previousIndex = previous ? entries.lastIndexOf(previous) : -1;

const messages = entries
	.slice(previousIndex + 1, lastIndex)
	.filter((entry) => entry.type === "message" && entry.message)
	.map((entry) => entry.message);

// The live hook receives the files this stretch of work touched; a replay has to
// reconstruct them from the tool calls, or the payload trimming never engages and
// the measurement flatters the old behaviour.
const fileOps = { read: new Set(), written: new Set(), edited: new Set() };
for (const message of messages) {
	const calls =
		message.role === "assistant" && Array.isArray(message.content)
			? message.content.filter((block) => block?.type === "toolCall")
			: message.role === "toolResult"
				? (message.nestedCalls?.calls ?? [])
				: [];
	for (const call of calls) {
		const path = call?.arguments?.path;
		if (typeof path !== "string") continue;
		if (call.name === "read") fileOps.read.add(path);
		else if (call.name === "write") fileOps.written.add(path);
		else if (call.name === "edit") fileOps.edited.add(path);
	}
}

// REPLAY_NO_FILEOPS=1 zeroes the file list, which turns the payload trimming off
// for fresh writes. Running both ways isolates what the trimming is worth.
if (process.env.REPLAY_NO_FILEOPS) {
	fileOps.read.clear();
	fileOps.written.clear();
	fileOps.edited.clear();
}

const model = {
	type: "classifier",
	id: MODEL,
	name: MODEL,
	api: "typesafe-system-one",
	provider: PROVIDER,
	baseUrl: BASE_URL,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 262144,
};

const { handlers } = await loadExt();
const ctx = {
	hasUI: true,
	ui: { notify: (message, level) => console.log(`[${level ?? "info"}] ${message}`) },
	modelRegistry: {
		findOfType: () => model,
		find: () => undefined,
		hasConfiguredAuth: () => true,
		classify: (_model, context) =>
			classify(model, { state: { span: context.state.span }, questions: context.questions }, {
				apiKey: KEY,
				signal: new AbortController().signal,
			}),
	},
};

const report = (label, summary) => ({
	label,
	chars: summary.length,
	nested: summary.split("## Compacted history").length - 1,
	obsolete: (summary.match(/\/jev-compact/gu) ?? []).length,
	dropped: (summary.match(/«\d+ chars of /gu) ?? []).length,
	onDisk: [...summary.matchAll(/«(\d+) chars of /gu)].reduce((sum, hit) => sum + Number(hit[1]), 0),
	rawKey: /nace_sk_[A-Za-z0-9_-]{20,}/u.test(summary),
});

console.log(`session:   ${file.split("/").pop()}`);
console.log(`messages:  ${messages.length} (since the previous compaction)`);
console.log(`previous:  ${previous ? `${previous.summary.length} chars` : "none"}`);
console.log(`fileOps:   ${fileOps.read.size} read, ${fileOps.written.size} written, ${fileOps.edited.size} edited\n`);

const started = Date.now();
const result = await handlers.session_before_compact(
	{
		preparation: {
			firstKeptEntryId: last.firstKeptEntryId,
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: last.tokensBefore,
			previousSummary: previous?.summary,
			fileOps,
			settings: {},
		},
		branchEntries: [],
		reason: "manual",
		willRetry: false,
		signal: new AbortController().signal,
	},
	ctx,
);

if (!result?.compaction) {
	console.log("selector declined (fell back to pi's summarizer)");
	process.exit(1);
}

const rows = [report("session file", last.summary), report("this build", result.compaction.summary)];
console.log("what                 chars    nested  /jev-compact  raw key   dropped  on-disk ch");
for (const row of rows) {
	console.log(
		`${row.label.padEnd(18)} ${String(row.chars).padStart(7)} ${String(row.nested).padStart(8)} ` +
			`${String(row.obsolete).padStart(12)} ${(row.rawKey ? "yes" : "no").padStart(7)} ` +
			`${String(row.dropped).padStart(8)} ${String(row.onDisk).padStart(9)}`,
	);
}
const details = result.compaction.details.classifier;
console.log(
	`\nspans scored: ${details.spans} | kept: ${details.kept.length} ` +
		`(${details.kept.filter((entry) => entry.origin === "previous").length} from the earlier summary) | ${Date.now() - started}ms`,
);
if (process.env.REPLAY_DUMP) {
	writeFileSync(process.env.REPLAY_DUMP, result.compaction.summary);
	console.log(`[dump] full summary written to ${process.env.REPLAY_DUMP}`);
}

console.log("\n--- first 700 chars ---");
console.log(result.compaction.summary.slice(0, 700));
