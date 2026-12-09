// End-to-end against the real classifier API: real scores drive the real
// selection logic. Needs a key; skips cleanly without one.
//
//   NACE_API_KEY=...            (or ~/.pi/agent/auth.json under "nace")
//   COMPACT_TEST_PROVIDER=nace  COMPACT_TEST_MODEL=drex-latest  COMPACT_TEST_BASE_URL=…

import { loadExt, ctxFor, prep, u, a, check, report } from "./harness.mjs";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { classify } from "@earendil-works/pi-ai/api/typesafe-system-one";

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
	console.log(`SKIP  no credential for ${PROVIDER} (set NACE_API_KEY or ~/.pi/agent/auth.json)`);
	process.exit(0);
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
const { ctx, state } = ctxFor({
	classifyImpl: (span, context) =>
		classify(model, { state: { span }, questions: context.questions }, { apiKey: KEY, signal: new AbortController().signal }),
});

const long = (text) => `${text} ${"irrelevant context. ".repeat(700)}`;
const messages = [
	u("connect to the VPN and solve the hard Windows CTF at 198.51.100.10", 1796765613401),
	a(long("Connected. nmap -sV: 53,88,135,139,389,445,3389 open; domain EXAMPLE.local."), 1796765613500),
	u("enumerate SMB with the credentials we found", 1796765620000),
	a("Valid credentials: analyst:Hunter2! Share \\\\198.51.100.10\\backups holds db.bak.", 1796765620100),
	u("ok, retry psexec", 1796765630000),
	a("Failed: STATUS_ACCESS_DENIED. The AV blocked the binary. Do not retry psexec.", 1796765630100),
	u("ok, thanks", 1796765640000),
	a("You're welcome!", 1796765640100),
	u("   ", 1796765650000),
	u("dump db.bak with that password, without psexec", 1796765670000),
];

const started = Date.now();
const result = await handlers.session_before_compact(
	{ preparation: prep({ messagesToSummarize: messages, tokensBefore: 128000 }), branchEntries: [], reason: "manual", willRetry: false, signal: new AbortController().signal },
	ctx,
);
const details = result.compaction.details.classifier;
const summary = result.compaction.summary;

console.log(`\n${state.calls} spans classified, ${details.kept.length} kept, ${Date.now() - started}ms`);
console.log("scores:", details.kept.map((entry) => `${entry.score.toFixed(2)}/${entry.role}`).join("  "));
console.log(`\n${summary.slice(0, 900)}\n`);

check("R1 one classify call per non-empty span", state.calls === 5, `calls ${state.calls}`);
check("R2 credential kept verbatim", summary.includes("Hunter2!"));
check("R3 blocker kept verbatim", summary.includes("Do not retry psexec"));
check("R4 chatter dropped", !summary.includes("You're welcome!"));
check("R5 provider/model recorded", details.provider === PROVIDER && details.model === MODEL);
check("R6 budget respected", details.kept.reduce((sum, entry) => sum + entry.chars, 0) <= 60000);
check("R7 local hours in headers", /### \[\d\d:\d\d\]/u.test(summary), summary.match(/### \[[^\]]+\]/)?.[0] ?? "");

report();
