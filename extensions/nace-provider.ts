/**
 * Nace provider — registers Nace's Drex decision models as Pi classifiers.
 *
 * Nace serves the same wire as TypeSafe's System One API (`POST {baseUrl}/systemone`
 * with `{ model, state, questions }`), so a Drex model is a Pi `classifier` model
 * pointed at `https://console.nace.ai/v1`.
 *
 * Why this lives in an extension and not models.json: `modelFromJson` drops
 * `type`, so every models.json entry becomes a chat model. Classifier models only
 * exist through `pi.registerProvider()`, and a registered provider has no
 * `classify()` unless the extension supplies the implementation — Pi's built-in
 * `api/*` modules are not on the extension import map, so the transport is here.
 *
 * Auth, in order: a stored credential in ~/.pi/agent/auth.json under "nace",
 * then NACE_API_KEY. Note that `pi auth check --provider nace` reports
 * provider_not_found: that command composes providers without loading
 * extensions, so an extension-registered provider only resolves inside a
 * session (it reports ready there).
 *
 * Decision models never appear in /model. Reach them from codemode:
 *   const drex = await models.getModelOfType("classifier", "nace", "drex-latest");
 */

import { envApiKeyAuth } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BASE_URL = "https://console.nace.ai/v1";
const API = "typesafe-system-one" as const;
/** Drex Max publishes a 262,144-token context window. */
const CONTEXT_WINDOW = 262_144;
const TIMEOUT_MS = 60_000;

const MODELS = [
	{ id: "drex-latest", name: "Drex", description: "Follows the current Drex Max release" },
	{ id: "drex-max-v1.2", name: "Drex Max v1.2", description: "Pinned multimodal decision model" },
	{ id: "drex-max-finance", name: "Drex Max Finance", description: "Finance-tuned decision model" },
];

type Question =
	| { type: "choice"; instructions: string; criteria: Record<string, string> }
	| { type: "score"; instructions: string; criteria: string[] }
	| { type: "bool"; instructions: string; criteria: { true: string; false: string } };

interface ClassifyContext {
	state: Record<string, unknown>;
	images?: unknown[];
	questions: Record<string, Question>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const number = (value: unknown, what: string): number => {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`invalid ${what}`);
	return value;
};

/** Typed questions in, calibrated answers out. `bool` is `noul` on the wire. */
function toWire(questions: Record<string, Question>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(questions).map(([id, question]) => [
			id,
			question.type === "bool" ? { ...question, type: "noul" } : question,
		]),
	);
}

function parseAnswers(body: Record<string, unknown>, questions: Record<string, Question>) {
	const answers: Record<string, unknown> = {};
	const raw = isRecord(body.answers) ? body.answers : {};
	for (const [id, question] of Object.entries(questions)) {
		const answer = raw[id];
		if (!isRecord(answer)) throw new Error(`no answer for "${id}"`);
		if (question.type === "score") {
			if (answer.type !== "score") throw new Error(`no score answer for "${id}"`);
			answers[id] = { type: "score", score: number(answer.score, `score for "${id}"`), confidence: 0 };
		} else if (question.type === "choice") {
			if (answer.type !== "choice" || typeof answer.choice !== "string") {
				throw new Error(`no choice answer for "${id}"`);
			}
			const probabilities = isRecord(answer.probabilities) ? answer.probabilities : {};
			answers[id] = {
				type: "choice",
				choice: answer.choice,
				probabilities: Object.fromEntries(
					Object.entries(probabilities).map(([label, p]) => [label, number(p, `probability "${id}.${label}"`)]),
				),
				confidence: typeof answer.confidence === "number" ? answer.confidence : 0,
			};
		} else {
			if (answer.type !== "noul") throw new Error(`no bool answer for "${id}"`);
			answers[id] = { type: "bool", probability: number(answer.noul, `probability for "${id}"`) };
		}
	}
	return answers;
}

function usageOf(body: Record<string, unknown>) {
	const raw = body.usage;
	if (!isRecord(raw) || typeof raw.input_tokens !== "number") return undefined;
	const input = raw.input_tokens;
	const output = typeof raw.output_tokens === "number" ? raw.output_tokens : 0;
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * One System One classification. Never rejects: failures come back as a
 * `stopReason: "error"` result, which is what the registry contract expects.
 */
async function classify(
	model: {
		id: string;
		api: string;
		provider: string;
		baseUrl: string;
		input: string[];
	},
	context: ClassifyContext,
	options?: { apiKey?: string; headers?: Record<string, string>; signal?: AbortSignal },
) {
	const result: Record<string, unknown> = {
		api: model.api,
		provider: model.provider,
		model: model.id,
		answers: {},
		stopReason: "stop",
		timestamp: Date.now(),
	};

	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(new Error("timeout")), TIMEOUT_MS);
	const onAbort = () => timeout.abort(options?.signal?.reason);
	options?.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		if (context.images?.length) throw new Error("this build of the Nace provider is text-only");
		const response = await fetch(`${model.baseUrl.replace(/\/+$/u, "")}/systemone`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(options?.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
				...options?.headers,
			},
			body: JSON.stringify({ model: model.id, state: context.state, questions: toWire(context.questions) }),
			signal: timeout.signal,
		});
		const text = await response.text();
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
		}
		if (!response.ok || !isRecord(body)) {
			throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
		}
		if (typeof body.model === "string") result.model = body.model;
		if (typeof body.request_id === "string") result.responseId = body.request_id;
		const usage = usageOf(body);
		if (usage) result.usage = usage;
		result.answers = parseAnswers(body, context.questions);
		return result;
	} catch (error) {
		result.stopReason = options?.signal?.aborted ? "aborted" : "error";
		result.errorMessage = error instanceof Error ? error.message : String(error);
		return result;
	} finally {
		clearTimeout(timer);
		options?.signal?.removeEventListener("abort", onAbort);
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("nace", {
		name: "Nace",
		baseUrl: BASE_URL,
		api: API,
		auth: { apiKey: envApiKeyAuth("Nace API key", ["NACE_API_KEY"]) },
		classifiers: { [API]: { classify } },
		models: MODELS.map(({ id, name, description }) => ({
			id,
			name,
			description,
			type: "classifier" as const,
			// Non-chat models ignore the provider-level `api`; each one must repeat it.
			api: API,
			input: ["text"] as "text"[],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: CONTEXT_WINDOW,
		})),
	} as never);
}
