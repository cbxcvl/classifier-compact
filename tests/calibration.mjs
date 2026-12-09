// Calibration check: does the keep-score floor transfer between decision
// models? Sends the same spans to both and compares. Needs both keys.
//
//   NACE_API_KEY + TYPESAFE_API_KEY   (or ~/.pi/agent/auth.json)

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { classify } from "@earendil-works/pi-ai/api/typesafe-system-one";

const stored = (provider) => {
	try {
		return JSON.parse(readFileSync(`${homedir()}/.pi/agent/auth.json`, "utf8"))[provider]?.key;
	} catch {
		return undefined;
	}
};

const TARGETS = {
	jev: {
		key: process.env.TYPESAFE_API_KEY ?? stored("typesafe"),
		model: {
			type: "classifier", id: "jev-latest", name: "Jev", api: "typesafe-system-one",
			provider: "typesafe", baseUrl: "https://api.typesafe.ai/v1", input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000,
		},
	},
	drex: {
		key: process.env.NACE_API_KEY ?? stored("nace"),
		model: {
			type: "classifier", id: "drex-latest", name: "Drex", api: "typesafe-system-one",
			provider: "nace", baseUrl: "https://console.nace.ai/v1", input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 262144,
		},
	},
};

const missing = Object.entries(TARGETS).filter(([, target]) => !target.key).map(([name]) => name);
if (missing.length > 0) {
	console.log(`SKIP  no credential for: ${missing.join(", ")}`);
	process.exit(0);
}

// Must match the criteria the extension sends, or the comparison is meaningless.
const QUESTIONS = {
	value: {
		type: "score",
		instructions:
			"How much would an engineer resuming this task need the content of `span`, given that the task prompt, the files on disk, and the other kept spans are available?",
		criteria: [
			"Noise: greetings, acknowledgements, no information",
			"Regenerable or already restated: re-runnable command output, platitudes",
			"Useful context: partially recoverable from the task or the files on disk",
			"Essential: goal, constraint, credential, path, decision, or blocker that is not recoverable elsewhere",
		],
	},
	role: {
		type: "choice",
		instructions: "What does `span` contribute to resuming the work? Judge by its content, not by who spoke.",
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
};

const SPANS = [
	["goal", "connect to the VPN and solve the hard Windows CTF at 198.51.100.10"],
	["nmap", "[User]: enumerate\n[Assistant]: nmap -sV 198.51.100.10: 53/tcp domain, 88/tcp kerberos-sec, 445/tcp microsoft-ds"],
	["creds", "[User]: check smb\n[Assistant]: Valid credentials: analyst:Hunter2! Share \\\\198.51.100.10\\backups holds db.bak"],
	["blocker", "[User]: retry psexec\n[Assistant]: Failed: STATUS_ACCESS_DENIED. The AV blocked the binary. Do not retry psexec."],
	["chatter", "[User]: ok, thanks\n[Assistant]: You're welcome!"],
	["decision", "[User]: now what\n[Assistant]: I will use pywinrm instead of psexec because the AV blocks binaries; the backup account can read the backups share."],
	["path", "[User]: where is the code\n[Assistant]: The parser is in agent/tools.go:142 and the test in agent/tools_test.go"],
	["runnable", "[Assistant]: go build ./... -> ok; go test ./... -> FAIL TestRecon (expected)"],
	["constraint", "[User]: do not use psexec, the AV blocks it\n[Assistant]: Understood, using winrm."],
	["next", "[User]: next step?\n[Assistant]: Next: extract db.bak and look for service hashes."],
];

const score = async (target, span) => {
	const result = await classify(target.model, { state: { span }, questions: QUESTIONS }, { apiKey: target.key, signal: new AbortController().signal });
	if (result.stopReason !== "stop") return { score: Number.NaN, role: "ERROR" };
	return { score: Math.round(result.answers.value.score * 100) / 100, role: result.answers.role.choice };
};

console.log("span         jev    drex    delta   role");
const rows = [];
for (const [label, span] of SPANS) {
	const [jev, drex] = await Promise.all([score(TARGETS.jev, span), score(TARGETS.drex, span)]);
	rows.push({ label, jev: jev.score, drex: drex.score });
	console.log(
		`${label.padEnd(12)} ${String(jev.score).padEnd(6)} ${String(drex.score).padEnd(7)} ${(drex.score - jev.score).toFixed(2).padEnd(7)} ${jev.role} -> ${drex.role}`,
	);
}

const mean = (key) => (rows.reduce((sum, row) => sum + row[key], 0) / rows.length).toFixed(2);
const biggestGap = Math.max(...rows.map((row) => Math.abs(row.drex - row.jev)));
console.log(`\nmean: jev ${mean("jev")} | drex ${mean("drex")} | largest gap ${biggestGap.toFixed(2)}`);
console.log(`keep floor 1.8 transfers: ${biggestGap < 1 ? "yes" : "NO — recalibrate PI_JEV_COMPACT_FLOOR"}`);

// Guards that the floor is still a sane separator for both models.
const noiseDrex = rows.find((row) => row.label === "chatter").drex;
const credsDrex = rows.find((row) => row.label === "creds").drex;
const noiseJev = rows.find((row) => row.label === "chatter").jev;
const credsJev = rows.find((row) => row.label === "creds").jev;
if (biggestGap >= 1 || noiseDrex >= 1.8 || credsDrex < 1.8 || noiseJev >= 1.8 || credsJev < 1.8) {
	console.log("\nFAIL  calibration drift");
	process.exitCode = 1;
} else {
	console.log("PASS  calibration: noise below the floor, essentials above, for both models");
}
