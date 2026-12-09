/**
 * Classifier compaction — ranking-driven, extractive context compaction for pi.
 *
 * TypeSafe's Jev (System One) and Nace's Drex are *classifiers*: they answer
 * typed questions with calibrated probabilities and never write prose. That is
 * exactly what a compactor needs in front of the summarizer:
 *
 *   1. Split the messages pi is about to discard into spans (one per user turn).
 *   2. Ask Jev, per span, "how much would an engineer resuming this task need
 *      this?" on a 0-3 score. The role label comes back with it for the session
 *      entry's details, and is deliberately kept out of the summary text: the
 *      label is soft and the user's own phrasing pulls it toward "goal".
 *   3. Keep the spans whose score clears the floor, best first, until the
 *      verbatim budget is spent. The earliest span (the session goal) is always
 *      kept: policy lives in code, not in the classifier.
 *   4. Either concatenate them chronologically (`extractive`, no extra LLM cost,
 *      nothing paraphrased away) or hand the survivors to a cheap chat model
 *      that writes pi's usual structured summary (`polished`).
 *
 * Three entry points, one core:
 *   session_before_compact  auto-compaction, /compact, overflow recovery
 *   session_before_tree     /tree branch summaries
 *   /classify-compact       preview the result, edit it, then write it
 *
 * If Jev is missing, errors, aborts, or keeps nothing, the handlers return
 * undefined and pi's built-in summarization runs unchanged: this extension can
 * only make compaction better, never block it.
 *
 * Enable in <project>/.pi/settings.json (or ~/.pi/agent/settings.json):
 *   { "extensions": ["extensions/classifier-compact.ts"] }
 * (project-settings paths resolve from the .pi directory)
 * Requires credentials for the classifier provider (Nace by default, TypeSafe
 * also works: both speak the System One protocol).
 *
 * Env overrides:
 *   PI_COMPACT_MODE          extractive | polished | off   (default extractive)
 *   PI_COMPACT_PROVIDER      nace | typesafe               (default nace)
 *   PI_COMPACT_MODEL         drex-latest | jev-latest      (default drex-latest)
 *   PI_COMPACT_BUDGET        verbatim budget, chars        (default 60000)
 *   PI_COMPACT_SPAN_CHARS    max chars per span            (default 12000)
 *   PI_COMPACT_FLOOR         keep-score floor, 0-3         (default 1.8)
 *   PI_COMPACT_POLISH        provider/model for polished   (default commandcode/deepseek/deepseek-v4.1-flash)
 *   PI_COMPACT_PAYLOAD       on | off: drop file bodies that are on disk (default on)
 *
 * Usage: pi -e .pi/extensions/classifier-compact.ts   (or via settings "extensions")
 */

import type {
	CompactionResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { convertToLlm, prepareBranchEntries, serializeConversation } from "@earendil-works/pi-coding-agent";
import { uuidv7 } from "@earendil-works/pi-ai";

type Msg = Parameters<typeof convertToLlm>[0][number];

type Mode = "extractive" | "polished" | "off";
type Role = "goal" | "constraint" | "decision" | "state" | "blocker" | "next_step" | "noise";

/** `PI_COMPACT_*`, with the pre-rename `PI_JEV_COMPACT_*` still honored. */
const env = (name: string, fallback: string): string =>
	process.env[`PI_COMPACT_${name}`] ?? process.env[`PI_JEV_COMPACT_${name}`] ?? fallback;

const MODE = env("MODE", "extractive") as Mode;
const PROVIDER = env("PROVIDER", "nace");
const MODEL_ID = env("MODEL", "drex-latest");
const POLISH = env("POLISH", "commandcode/deepseek/deepseek-v4.1-flash");
const BUDGET_CHARS = Number(env("BUDGET", "60000"));
const KEEP_FLOOR = Number(env("FLOOR", "1.8"));

/** Human name for the classifier, used in summaries and notifications. */
const LABEL = PROVIDER === "nace" ? "Drex" : PROVIDER === "typesafe" ? "Jev" : `${PROVIDER}/${MODEL_ID}`;

/** Jev's context window is 64k tokens; one span must stay well below it. */
const SPAN_MAX_CHARS = Number(env("SPAN_CHARS", "12000"));
/** Below this a span is chatter regardless of how much budget is left. */
const NOISE_FLOOR = 0.5;
/** Never send more than this many classify calls for one compaction. */
const MAX_SPANS = 60;

/**
 * A span recovered from an earlier summary is second-hand: it already survived
 * one compaction, so it competes on slightly worse footing than fresh history.
 */
const PREVIOUS_WEIGHT = 0.85;

/** File lists are metadata; a session that touched 300 files must not own the budget. */
const FILE_LIST_MAX_CHARS = 4000;
/** Parallel classify requests. */
const CONCURRENCY = 4;

/**
 * How many time windows the selection spreads across, so a session that ran for
 * a day does not summarize into five spans from its last hour. One span per
 * window is taken best-first; the remaining budget is then spent by score as
 * before. 0 or 1 disables the spread and restores the plain ranking.
 */
const COVERAGE_BUCKETS = Number(env("COVERAGE", "8"));
/** Below this the session is too short for a window to mean anything. */
const COVERAGE_MIN_SPAN_MS = 90 * 60 * 1000;

/**
 * A provider that stops answering must not stall compaction. Every classify call
 * is bounded by this, independently of whether the provider honors the abort
 * signal: a hung request would otherwise hold `/compact` until the user aborts.
 */
const TIMEOUT_MS = Number(env("TIMEOUT", "20000"));
/** The polish pass is one chat completion over the whole selection: slower. */
const POLISH_TIMEOUT_MS = Number(env("POLISH_TIMEOUT", "120000"));

/**
 * The 0-3 ladder is what makes the budget meaningful: measured against Jev
 * 1.14, a session goal lands near 2.7, a credential or a blocker near 3.0,
 * re-runnable tool output near 2.2, and "tenta de novo" chatter near 0.4.
 */
const VALUE_CRITERIA = [
	"Noise: greetings, acknowledgements, no information",
	"Regenerable or already restated: re-runnable command output, platitudes",
	"Useful context: partially recoverable from the task or the files on disk",
	"Essential: goal, constraint, credential, path, decision, or blocker that is not recoverable elsewhere",
];

type Origin = "history" | "previous";

interface RawSpan {
	text: string;
	timestamp: number;
	origin: Origin;
	/** Time-of-day recovered from an earlier summary's header, when it had one. */
	label?: string;
}

interface SpanScore extends RawSpan {
	/** Position in the merged, chronological list. The lowest one is the session goal. */
	order: number;
	score: number;
	role: Role;
}

interface Selection {
	summary: string;
	/** Number of spans the classifier saw. */
	spans: number;
	/** Spans that survived, in chronological order. */
	kept: SpanScore[];
	/** Characters of verbatim content. */
	chars: number;
	/** How many time windows the session was split into, and how many were kept. */
	coverage: { buckets: number; windows: number };
	/** File bodies replaced by markers, and how many characters that saved. */
	payload: PayloadStats;
}

/** How much of the summary is markers instead of file bodies. */
interface PayloadStats {
	dropped: number;
	chars: number;
}

interface FileOps {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

/**
 * Preview state for /classify-compact. `capture` runs the normal selection but
 * returns `cancel` so nothing is written; `reuse` writes the draft the user
 * approved, without paying for a second classify round.
 */
const preview: { phase: "idle" | "capture" | "reuse"; draft?: CompactionResult } = { phase: "idle" };

/**
 * Recognizable bearer credentials are masked, before a span is classified, so
 * the raw token never leaves the machine. Account passwords are deliberately
 * left alone: keeping `analyst:Hunter2!` usable is the point of
 * extractive compaction, and a heuristic that also eats those would break the
 * cases this extension exists for.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
	/\b(?:nace_sk|apikey)_[A-Za-z0-9_-]{8,}/gu,
	/\bsk-[A-Za-z0-9_-]{16,}/gu,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/gu,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}/gu,
	/\bAKIA[0-9A-Z]{16}\b/gu,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
];

/**
 * `strict` also masks credentials inside URLs (`postgres://user:pass@host`), query
 * tokens and private keys. The password is kept recognizable — user, host, db and
 * the shape of the URL survive — so the summary still says *which* credential it
 * was. Off by default: on a CTF the credential is the work product, and masking it
 * would cost the next agent the exact string that took all day to find.
 */
const STRICT_MASK = env("MASK", "basic") === "strict";
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]{4,})(@)/gu;
const QUERY_TOKEN = /([?&](?:access_token|api_?key|auth|password|secret|token)=)([^&\s"']{6,})/giu;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu;

/** Enough to recognize which key it was, not enough to use it. */
function maskToken(token: string): string {
	if (token.length < 16) return "«redacted»";
	return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

function maskSecrets(text: string): string {
	let masked = text.replace(/\bBearer\s+([A-Za-z0-9._-]{16,})/gu, (_match, token: string) => `Bearer ${maskToken(token)}`);
	for (const pattern of SECRET_PATTERNS) masked = masked.replace(pattern, (token: string) => maskToken(token));
	if (STRICT_MASK) {
		masked = masked
			.replace(URL_CREDENTIAL, (_match, scheme: string, _password: string, at: string) => `${scheme}«redacted»${at}`)
			.replace(QUERY_TOKEN, (_match, key: string) => `${key}«redacted»`)
			.replace(PRIVATE_KEY, "«redacted private key»");
	}
	return masked;
}

/** Payloads shorter than this are cheap to quote, so they are left alone. */
const PAYLOAD_MIN_CHARS = 600;
const TRIM_PAYLOADS = env("PAYLOAD", "on") !== "off";

/**
 * Files whose bytes the next agent can restore with one `read`: the ones this turn
 * touched, plus the ones earlier summaries already listed.
 */
function collectPaths(fileOps: FileOps | undefined, summary: string | undefined): string[] {
	const paths = new Set<string>();
	if (fileOps) for (const path of [...fileOps.read, ...fileOps.written, ...fileOps.edited]) paths.add(path);
	for (const list of summary?.matchAll(/<(?:read|modified)-files>([\s\S]*?)<\/(?:read|modified)-files>/gu) ?? []) {
		for (const line of list[1].split("\n")) {
			const path = line.trim();
			if (path.length > 8 && !path.startsWith("…")) paths.add(path);
		}
	}
	return [...paths].slice(0, 400);
}

/**
 * `write(path="…", content="…")` quotes a file body that is already on disk. The
 * summarizer spends thousands of chars on bytes that a single `read` restores, and
 * the classifier cannot see that: it is handed the clipped span, not the file list.
 * So the code decides: keep the call, drop the body, say what was dropped.
 *
 * Two cases are trimmed. A call naming a file we know is on disk (this turn's
 * fileOps, or an earlier summary's file list). And a payload our own clip cut in
 * half: a truncated file body whose path may have been cut with it is worthless as
 * content, so it is not worth the budget either. A complete body for an unknown
 * path stays, because that one might be the only copy of what was written.
 */
function trimRegenerablePayloads(text: string, paths: readonly string[], stats?: PayloadStats): string {
	if (!TRIM_PAYLOADS || !text.includes('content="')) return text;

	let out = "";
	let cursor = 0;
	for (;;) {
		const at = text.indexOf('content="', cursor);
		if (at < 0) break;
		const start = at + 'content="'.length;

		// Walk the JSON string by hand: a \" inside the payload must not end it.
		let index = start;
		let escaped = false;
		while (index < text.length) {
			const char = text[index];
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') break;
			index += 1;
		}
		const terminated = index < text.length;
		const body = text.slice(start, terminated ? index : text.length);

		// Argument bounds: calls are joined with "; ", so a path on either side of
		// the payload belongs to this call and not to its neighbour.
		const callStart = Math.max(text.lastIndexOf("; ", start), text.lastIndexOf("]: ", start));
		const stop = terminated ? text.indexOf("; ", index + 1) : -1;
		const callEnd = stop < 0 ? Math.min(index + 300, text.length) : stop;
		const head = text.slice(Math.max(0, callStart), start);
		// Only a write/edit argument is a file body. A heredoc that echoes one
		// (`bash(command="… write(content=\"…")`) is code being quoted, and cutting
		// it would drop text that is not a copy of anything.
		if (!/^(?:\]:\s*)?(?:write|edit)\(/u.test(head)) {
			// Not a file write: leave the text alone and resume scanning past it.
			if (!terminated) return out + text.slice(cursor);
			cursor = index;
			continue;
		}
		const region = `${head} ${text.slice(terminated ? index + 1 : index, callEnd)}`;
		const named = paths.find((candidate) => region.includes(`path="${candidate}"`));

		// A body our clip (or an earlier round's clip) cut is a fragment: half a file,
		// with no path left to identify it. Worthless as content, so not worth budget.
		const fragment = !terminated || /\[\s*\.\.\.\s*\d+ chars omitted\s*\.\.\.\s*\]/u.test(body);
		const trim = body.length >= PAYLOAD_MIN_CHARS && (named !== undefined || fragment);
		if (trim && stats) {
			stats.dropped++;
			stats.chars += body.length;
		}
		out += text.slice(cursor, start);
		out += trim
			? named
				? `«${body.length} chars of ${named} omitted: on disk, read it»`
				: `«${body.length} chars of a clipped file write omitted: read the file you wrote»`
			: body;
		if (!terminated) return out;
		cursor = index;
	}
	return out + text.slice(cursor);
}

/** Keep both ends of an oversized span: the prompt/decision and the outcome. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const half = Math.floor((max - 80) / 2);
	return `${text.slice(0, half)}\n\n[... ${text.length - max} chars omitted ...]\n\n${text.slice(-half)}`;
}

function timestampOf(messages: readonly Msg[]): number {
	for (const message of messages) {
		const timestamp = (message as { timestamp?: unknown }).timestamp;
		if (typeof timestamp === "number") return timestamp;
	}
	return Date.now();
}

/** One span per user turn; a turn is the unit a human would call "a piece of work". */
function buildSpans(messages: readonly Msg[], paths: readonly string[], stats?: PayloadStats): RawSpan[] {
	const spans: RawSpan[] = [];
	let current: Msg[] = [];

	const flush = () => {
		if (current.length === 0) return;
		const text = serializeConversation(convertToLlm(current));
		// serializeConversation always emits role markers, so a plain trim() never
		// fires; strip them to drop a turn that carried no content at all.
		if (text.replace(/\[(?:User|Assistant|System|Tool[^\]]*)\]:?/gu, "").trim().length > 0) {
			spans.push({
				text: maskSecrets(clip(trimRegenerablePayloads(text, paths, stats), SPAN_MAX_CHARS)),
				timestamp: timestampOf(current),
				origin: "history",
			});
		}
		current = [];
	};

	for (const message of messages) {
		if ((message as { role?: string }).role === "user") flush();
		current.push(message);
	}
	flush();

	// Oldest spans go first when there are too many: the recent past is likelier to matter.
	return spans.slice(-MAX_SPANS);
}

/**
 * An earlier summary is not sacred text: it is more spans. Copying it whole is
 * what makes summaries compound — every round re-embeds the previous one, and
 * obsolete instructions survive forever. Folding it back into the candidate set
 * lets the classifier drop what has been superseded.
 */
function spansFromPreviousSummary(summary: string | undefined, paths: readonly string[], stats?: PayloadStats): RawSpan[] {
	if (!summary?.trim()) return [];
	// A nested header is not always at the start of a line: once a summary is
	// quoted inside an excerpt it arrives as "[Assistant]: ## Compacted history…".
	// String.raw, because a plain template literal turns \s into s.
	const nested = new RegExp(
		String.raw`^(?:\[[^\]\n]{0,40}\]:?|>)?\s*(?:#{2,3}\s+(?:Compacted history\b.*|Previous summary|Selected excerpts|Turn context \(split turn\))|_.*span\(s\) (?:kept verbatim|selected by).*_)\s*$`,
		"gmu",
	);
	// Clipping keeps head and tail, so a header can arrive glued to the end of a
	// line ("… [trimmed] …## Compacted history"). This text is a summary we wrote,
	// so a header anywhere in it is our own marker, never content worth keeping.
	const glued =
		/#{2,3}\s+(?:Compacted history|Previous summary|Selected excerpts|Turn context \(split turn\))[^\n]{0,200}/gu;
	const note = /_[^_\n]{0,200}span\(s\) (?:kept verbatim|selected by)[^_\n]{0,300}_/gu;
	const flat = summary
		.replace(nested, "")
		.replace(glued, "")
		.replace(note, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (!flat) return [];

	const spans: RawSpan[] = [];
	const push = (text: string, label?: string) => {
		const body = maskSecrets(clip(trimRegenerablePayloads(text.trim(), paths, stats), SPAN_MAX_CHARS));
		if (body.replace(/\[(?:User|Assistant|System|Tool[^\]]*)\]:?/gu, "").trim().length === 0) return;
		spans.push({ text: body, timestamp: Date.now(), origin: "previous", label });
	};

	// split() with one capture group yields [preamble, label, body, label, body, …].
	// The suffix is what we emit for previous-origin spans, so it must be accepted
	// here too: otherwise the second round sees one huge headerless span, clips it,
	// and silently halves the summary.
	const parts = flat.split(/^### \[(\d\d:\d\d)\]\s*[\d.]+\/3(?:\s*\(from an earlier summary\))?\s*$/gmu);
	push(parts[0] ?? "");
	for (let index = 1; index < parts.length; index += 2) push(parts[index + 1] ?? "", parts[index]);

	// A summary with no section headers (pi's own, or a polished one) arrives whole.
	return spans.slice(-MAX_SPANS);
}

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		for (;;) {
			const index = next++;
			if (index >= items.length) return;
			out[index] = await fn(items[index]);
		}
	});
	await Promise.all(workers);
	return out;
}

function argmaxRole(probabilities: Record<string, number>): Role {
	let best: Role = "state";
	let bestP = -1;
	for (const [label, probability] of Object.entries(probabilities)) {
		if (probability > bestP) {
			best = label as Role;
			bestP = probability;
		}
	}
	return bestP >= 0.3 ? best : "state";
}

function formatTime(timestamp: number): string {
	// Local time: the summary is read by a human resuming work, not by a parser.
	const date = new Date(timestamp);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function assembleSummary(kept: SpanScore[]): string {
	const parts: string[] = [];

	parts.push(`## Compacted history (${LABEL}-selected)`);
	parts.push(
		`_${kept.length} span(s) selected by ${LABEL} (${PROVIDER}/${MODEL_ID}), in chronological order. ` +
			"Content below is quoted verbatim, not paraphrased._",
	);

	parts.push("## Selected excerpts");
	for (const entry of kept) {
		const when = entry.label ?? formatTime(entry.timestamp);
		// Say where an excerpt came from: a span out of an earlier summary was
		// already selected once, so it is not the raw transcript.
		const source = entry.origin === "previous" ? " (from an earlier summary)" : "";
		parts.push(`### [${when}] ${entry.score.toFixed(2)}/3${source}\n${entry.text}`);
	}

	return parts.join("\n\n");
}

function computeFileLists(fileOps: FileOps | undefined): { readFiles: string[]; modifiedFiles: string[] } {
	const ops = fileOps ?? { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
	const modified = new Set([...ops.written, ...ops.edited]);
	return { readFiles: [...ops.read].filter((file) => !modified.has(file)), modifiedFiles: [...modified] };
}

function formatFileList(tag: string, files: readonly string[]): string | undefined {
	if (files.length === 0) return undefined;
	const shown: string[] = [];
	let used = 0;
	for (const file of files) {
		if (used + file.length + 1 > FILE_LIST_MAX_CHARS) {
			shown.push(`… +${files.length - shown.length} more`);
			break;
		}
		shown.push(file);
		used += file.length + 1;
	}
	return `<${tag}>\n${shown.join("\n")}\n</${tag}>`;
}

function formatFileOps(fileOps: FileOps | undefined): string {
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	return [formatFileList("read-files", readFiles), formatFileList("modified-files", modifiedFiles)]
		.filter((part): part is string => part !== undefined)
		.join("\n\n");
}

function detailsFor(selection: Selection, fileOps: FileOps | undefined): Record<string, unknown> {
	return {
		classifier: {
			provider: PROVIDER,
			model: MODEL_ID,
			mode: MODE,
			spans: selection.spans,
			coverage: selection.coverage,
			payload: selection.payload,
			kept: selection.kept.map((entry) => ({
				timestamp: entry.timestamp,
				origin: entry.origin,
				role: entry.role,
				score: entry.score,
				chars: entry.text.length,
			})),
		},
		...computeFileLists(fileOps),
	};
}

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
}

/**
 * Bound one call: abort it (so the transport stops) and stop waiting for it
 * anyway. The race is what makes the bound real — a promise that ignores the
 * signal would otherwise be awaited forever.
 */
async function withDeadline<T>(
	signal: AbortSignal,
	run: (signal: AbortSignal) => Promise<T>,
	limitMs = TIMEOUT_MS,
): Promise<T> {
	if (!Number.isFinite(limitMs) || limitMs <= 0) return run(signal);
	const bounded = typeof AbortSignal.any === "function" ? AbortSignal.any([signal, AbortSignal.timeout(limitMs)]) : signal;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			run(bounded),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`call timed out after ${limitMs}ms`)), limitMs);
				// The user's abort must end the wait too: a provider that ignores the
				// signal would otherwise keep `/compact` open after it was cancelled.
				bounded.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Score every span with Jev, then spend the verbatim budget on the best ones.
 * Returns undefined whenever the built-in summarizer should take over instead.
 */
async function buildSelection(
	ctx: ExtensionContext,
	messages: readonly Msg[],
	signal: AbortSignal,
	previousSummary: string | undefined,
	/** Characters already spoken for: the split-turn prefix and the file lists. */
	reservedChars = 0,
	fileOps?: FileOps,
): Promise<Selection | undefined> {
	const classifier = ctx.modelRegistry.findOfType("classifier", PROVIDER, MODEL_ID);
	if (!classifier) {
		notify(ctx, `${LABEL} compaction: ${PROVIDER}/${MODEL_ID} not in the catalog, using default summarization`, "warning");		return;
	}
	if (!ctx.modelRegistry.hasConfiguredAuth(classifier)) {
		notify(ctx, `${LABEL} compaction: no credentials for ${PROVIDER}, using default summarization`, "warning");
		return;
	}

	// A file body quoted from either side is recoverable with one `read`, so it is
	// dropped before scoring: the classifier should judge the decision, not the bytes.
	const paths = collectPaths(fileOps, previousSummary);

	// Earlier-summary spans go first: they are older, and order decides what the
	// session goal is. Folding them in here is what stops summaries from nesting.
	const payload: PayloadStats = { dropped: 0, chars: 0 };
	const merged = [...spansFromPreviousSummary(previousSummary, paths, payload), ...buildSpans(messages, paths, payload)]
		.slice(-MAX_SPANS)
		.map((span, index) => ({ ...span, order: index }));
	if (merged.length === 0) return;

	// Identical spans cost a classify call and a slot of budget each, and repeat
	// themselves in the summary. Keep the first occurrence.
	const seen = new Set<string>();
	const unique = merged.filter((span) => {
		if (seen.has(span.text)) return false;
		seen.add(span.text);
		return true;
	});

	const scored = (
		await mapPool(unique, CONCURRENCY, async (span) => {
			// A single bad span must never take the compaction down with it: pi
			// catches handler exceptions and runs the default path, which would
			// write a compaction the user never saw during a /classify-compact preview.
			try {
				const result = await withDeadline(signal, (bounded) =>
					ctx.modelRegistry.classify(
						classifier,
						{
							state: { span: span.text },
							questions: {
								value: {
									type: "score",
									instructions:
										"How much would an engineer resuming this task need the content of `span`, " +
										"given that the task prompt, the files on disk, and the other kept spans are available?",
									criteria: VALUE_CRITERIA,
								},
								role: {
									type: "choice",
									instructions:
										"What does `span` contribute to resuming the work? Judge by its content, not by who spoke.",
									criteria: {
										goal: "The user states what they want",
										constraint: "A rule, limit, preference, or environment fact that must be respected",
										decision: "A choice was made, with its rationale",
										state: "Progress: what works, what changed, what was learned",
										blocker: "Something failed, is unknown, or is stuck",
										next_step: "The work that should happen next",
										noise: "None of the above",
									},
								},
							},
						},
						{ signal: bounded },
					),
				);

				if (result.stopReason !== "stop") return undefined;
				const value = result.answers?.value;
				const role = result.answers?.role;
				if (value?.type !== "score") return undefined;
				const score = Number(value.score);
				if (!Number.isFinite(score)) return undefined;
				return {
					...span,
					score: Math.min(3, Math.max(0, score)),
					role: role?.type === "choice" ? argmaxRole(role.probabilities) : "state",
				} satisfies SpanScore;
			} catch {
				return undefined;
			}
		})
	).filter((entry): entry is SpanScore => entry !== undefined);

	if (signal.aborted) return;
	if (scored.length === 0) {
		notify(ctx, `${LABEL} compaction: classifier failed on every span, using default summarization`, "warning");
		return;
	}

	// One budget for the whole summary: the fresh spans, the spans recovered from
	// the previous summary, and whatever the turn prefix and file lists reserved.
	// Scoring only the new spans is how a "60000 character budget" produced 93000.
	const available = Math.max(0, BUDGET_CHARS - reservedChars);
	const weight = (entry: SpanScore): number =>
		entry.score * (entry.origin === "previous" ? PREVIOUS_WEIGHT : 1);

	// When everything already fits, dropping anything only loses context, so the
	// floor drops to "is this pure chatter" instead of "is this essential".
	const totalChars = scored.reduce((sum, entry) => sum + entry.text.length, 0);
	const floor = totalChars <= available ? Math.min(KEEP_FLOOR, NOISE_FLOOR) : KEEP_FLOOR;

	// The earliest span is the session goal: kept even when it does not fit, which
	// overruns the budget by at most one clipped span. Policy, not a score.
	const goal = [...scored].sort((a, b) => a.order - b.order)[0];
	const ranked = [...scored].sort((a, b) => weight(b) - weight(a));
	if (process.env.PI_COMPACT_DEBUG) {
		// Why a span lost: the ranking is the whole decision, and it is invisible
		// from the summary alone. stderr keeps it out of the compaction result.
		for (const entry of ranked) {
			console.error(
				`  score ${weight(entry).toFixed(2)}${entry.origin === "previous" ? "*" : " "} ${entry.text.length.toString().padStart(6)}ch  ${entry.text.slice(0, 60).replace(/\s+/gu, " ")}`,
			);
		}
		console.error(`  budget ${BUDGET_CHARS} - reserved ${reservedChars} = ${available}`);
	}
	const selected: SpanScore[] = [];
	let used = 0;

	// A window per slice of the session. A short session, or one whose spans have
	// no timestamps, collapses to a single window: the first pass then takes the
	// best span and the second pass is exactly the plain ranking.
	const times = scored.map((entry) => entry.timestamp).filter((time) => Number.isFinite(time));
	const first = Math.min(...times);
	const last = Math.max(...times);
	const buckets =
		COVERAGE_BUCKETS > 1 && Number.isFinite(first) && Number.isFinite(last) && last - first >= COVERAGE_MIN_SPAN_MS
			? COVERAGE_BUCKETS
			: 1;
	const windowOf = (entry: SpanScore): number =>
		buckets === 1 || !Number.isFinite(entry.timestamp)
			? 0
			: Math.min(buckets - 1, Math.floor(((entry.timestamp - first) / (last - first)) * buckets));
	const covered = new Set<number>();

	if (goal) {
		selected.push(goal);
		used = goal.text.length;
		covered.add(windowOf(goal));
	}
	// First pass: the best span of each window, so the shape of the session
	// survives even when the budget only buys a handful of spans.
	for (const entry of ranked) {
		if (entry === goal) continue;
		if (weight(entry) < floor) continue;
		const window = windowOf(entry);
		if (covered.has(window)) continue;
		if (used + entry.text.length > available) continue;
		selected.push(entry);
		used += entry.text.length;
		covered.add(window);
	}
	// Second pass: whatever budget is left goes to the best spans, window-blind.
	for (const entry of ranked) {
		if (selected.includes(entry)) continue;
		if (weight(entry) < floor) continue;
		if (used + entry.text.length > available) continue;
		selected.push(entry);
		used += entry.text.length;
	}

	// Below the floor and no goal span worth keeping: let pi's summarizer handle it.
	if (!selected.some((entry) => weight(entry) >= floor)) {
		notify(ctx, `${LABEL} compaction: nothing scored above the floor, using default summarization`, "warning");
		return;
	}

	const kept = selected.sort((a, b) => a.order - b.order);
	return {
		summary: assembleSummary(kept),
		spans: merged.length,
		kept,
		chars: used,
		coverage: { buckets, windows: new Set(kept.map(windowOf)).size },
		payload,
	};
}

const POLISH_INSTRUCTIONS = `You rewrite selected excerpts of a software-engineering transcript into a resumption summary.

Keep every fact in the excerpts: paths, commands, credential names, error messages, decisions, numbers.
Do not invent anything, do not add work that is not in the excerpts, and do not drop a detail because it looks minor.
Output only the summary, in this exact markdown shape (omit a section when it is empty):

## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context`;

async function polishSelection(
	ctx: ExtensionContext,
	selection: string,
	customInstructions: string | undefined,
	signal: AbortSignal,
): Promise<string | undefined> {
	const slash = POLISH.indexOf("/");
	if (slash < 0) return undefined;
	const model = ctx.modelRegistry.find(POLISH.slice(0, slash), POLISH.slice(slash + 1));
	if (!model) {
		// Silent degradation is the worst outcome: the user asked for prose and got
		// excerpts, with no way to tell why.
		notify(ctx, `${LABEL} compaction: polish model ${POLISH} not in the catalog, keeping the extractive summary`, "warning");
		return undefined;
	}

	const parts = [POLISH_INSTRUCTIONS];
	if (customInstructions?.trim()) parts.push(`Extra focus requested by the user: ${customInstructions.trim()}`);
	parts.push(`<excerpts>\n${selection}\n</excerpts>`);

	try {
		const response = await withDeadline(signal, (bounded) =>
			ctx.modelRegistry.complete(
				model,
				{
					messages: [
						{
							role: "user" as const,
							content: [{ type: "text" as const, text: parts.join("\n\n") }],
							timestamp: Date.now(),
						},
					],
				},
				{ maxTokens: 4096, cacheRetention: "none", signal: bounded, sessionId: uuidv7() },
			),
			POLISH_TIMEOUT_MS,
		);
		const text = response.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n")
			.trim();
		return text.length > 0 ? text : undefined;
	} catch (error) {
		// Any failure falls back to the extractive summary, which is already built.
		notify(ctx, `${LABEL} compaction: polish failed (${(error as Error).message}), keeping the extractive summary`, "warning");
		return undefined;
	}
}

function runCompaction(ctx: ExtensionContext, customInstructions?: string): Promise<{ error?: Error }> {
	return new Promise((resolve) => {
		ctx.compact({
			customInstructions,
			onComplete: () => resolve({}),
			onError: (error) => resolve({ error }),
		});
	});
}

export default function (pi: ExtensionAPI) {
	if (MODE !== "off") {
		pi.on("session_before_compact", async (event, ctx): Promise<SessionBeforeCompactResult | undefined> => {
			const { preparation } = event;
			const signal = event.signal ?? new AbortController().signal;
			const capturing = preview.phase === "capture";

			// The second pass of /classify-compact: write exactly what the user approved.
			if (preview.phase === "reuse" && preview.draft) {
				const draft = preview.draft;
				preview.phase = "idle";
				preview.draft = undefined;
				return { compaction: draft };
			}

			/** Any early exit must still cancel a capture, or preview would fall back to a real compaction. */
			const bail = (): SessionBeforeCompactResult | undefined => {
				if (!capturing) return undefined;
				preview.phase = "idle";
				preview.draft = undefined;
				return { cancel: true };
			};

			// pi summarizes a split turn's prefix as its own section. Merging it into the
			// history span makes it disappear whenever that span scores below the floor,
			// so it is kept unconditionally — and budgeted for before selection runs.
			const prefix = clip(
				preparation.turnPrefixMessages.length > 0
					? serializeConversation(convertToLlm(preparation.turnPrefixMessages))
					: "",
				SPAN_MAX_CHARS,
			);
			const fileOps = formatFileOps(preparation.fileOps);
			const reserved =
				(prefix.trim().length > 0 ? prefix.length : 0) + (fileOps ? fileOps.length : 0);

			const selection = await buildSelection(
				ctx,
				preparation.messagesToSummarize,
				signal,
				preparation.previousSummary,
				reserved,
				preparation.fileOps,
			);
			if (!selection) return bail();

			let summary = selection.summary;
			if (MODE === "polished") {
				summary =
					(await polishSelection(ctx, summary, event.customInstructions, signal)) ?? summary;
			}

			if (prefix.trim().length > 0) summary += `\n\n## Turn context (split turn)\n${prefix}`;
			if (fileOps) summary += `\n\n${fileOps}`;
			summary = maskSecrets(summary);

			const compaction: CompactionResult = {
				summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: detailsFor(selection, preparation.fileOps),
			};

			if (capturing) {
				preview.phase = "idle";
				preview.draft = compaction;
				return { cancel: true };
			}

			notify(
				ctx,
				`${LABEL} compaction: kept ${selection.kept.length}/${selection.spans} spans ` +
					`(${Math.round(selection.chars / 4).toLocaleString()} of ` +
					`${Math.round(preparation.tokensBefore).toLocaleString()} tokens before)`,
			);

			return { compaction };
		});

		pi.on("session_before_tree", async (event, ctx) => {
			const { preparation } = event;
			if (!preparation.userWantsSummary || preparation.entriesToSummarize.length === 0) return;

			const signal = event.signal ?? new AbortController().signal;
			const prepared = prepareBranchEntries(preparation.entriesToSummarize);
			if (prepared.messages.length === 0) return;

			const fileOps = formatFileOps(prepared.fileOps);
			const selection = await buildSelection(
				ctx,
				prepared.messages,
				signal,
				undefined,
				fileOps ? fileOps.length : 0,
				prepared.fileOps,
			);
			if (!selection) return;

			let summary = selection.summary;
			if (MODE === "polished") {
				summary =
					(await polishSelection(ctx, summary, preparation.customInstructions, signal)) ?? summary;
			}

			if (fileOps) summary += `\n\n${fileOps}`;
			summary = maskSecrets(summary);

			notify(ctx, `${LABEL} branch summary: kept ${selection.kept.length}/${selection.spans} spans`);
			return { summary: { summary, details: detailsFor(selection, prepared.fileOps) } };
		});
	}

	pi.registerCommand("classify-compact", {
		description: "Preview the classifier-selected compaction, edit it, then write it",
		handler: async (args, ctx) => {
			const customInstructions = args.trim() || undefined;

			// No editor available, or the extension is off: compact normally. With MODE
			// off there is no hook to capture, so a capture pass would write the default
			// compaction straight through, behind the user's back.
			if (ctx.mode !== "tui" || MODE === "off") {
				ctx.compact({ customInstructions });
				return;
			}

			preview.phase = "capture";
			preview.draft = undefined;
			const attempt = await runCompaction(ctx, customInstructions);
			preview.phase = "idle";
			const draft = preview.draft;
			preview.draft = undefined;

			if (!draft) {
				const reason = attempt.error?.message ?? "nothing to compact";
				ctx.ui.notify(`${LABEL} compaction: no preview available (${reason})`, "warning");
				return;
			}

			const edited = await ctx.ui.editor(
				`${LABEL} compaction preview — ${(draft.details as { classifier?: { spans?: number } })?.classifier?.spans ?? "?"} spans scored. ` +
					"Submit to write, Esc to cancel.",
				draft.summary,
			);
			if (edited === undefined) {
				ctx.ui.notify(`${LABEL} compaction: cancelled, nothing written`, "info");
				return;
			}

			preview.phase = "reuse";
			preview.draft = { ...draft, summary: edited };
			const written = await runCompaction(ctx, customInstructions);
			preview.phase = "idle";
			preview.draft = undefined;

			if (written.error) ctx.ui.notify(`${LABEL} compaction failed: ${written.error.message}`, "error");
			else ctx.ui.notify(`${LABEL} compaction written`, "info");
		},
	});
}
