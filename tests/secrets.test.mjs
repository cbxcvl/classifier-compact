// Masking is opt-in beyond the recognizable key formats, because extractive
// compaction exists to keep exact strings. `strict` adds credentials inside URLs,
// query tokens and private keys; `basic` (the default) must stay untouched.

import { check, ctxFor, loadExt, prep, report, runCompact, u } from "./harness.mjs";

const setEnv = (name, value) => {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
};

const summarize = async (text) => {
	const { handlers } = await loadExt();
	const { ctx } = ctxFor({});
	const result = await runCompact(handlers, ctx, prep({ messagesToSummarize: [u(text, 1)] }));
	return result?.compaction.summary ?? "";
};

const DSN = "postgres://app:s3cret-pw@db.internal:5432/app?sslmode=require";
const API = "https://api.example.test/v1?token=abcd1234efgh5678&x=1";
const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\n-----END RSA PRIVATE KEY-----";

// S1: the default keeps a DSN usable — that is the whole point of quoting.
{
	setEnv("PI_COMPACT_MASK", undefined);
	const summary = await summarize(`Use ${DSN} to connect`);
	check("S1 basic keeps the DSN password", summary.includes("app:s3cret-pw@"), summary.includes("s3cret-pw") ? "kept" : "masked");
}

// S2: strict masks the password and keeps the rest of the URL readable.
{
	setEnv("PI_COMPACT_MASK", "strict");
	const summary = await summarize(`Use ${DSN} to connect`);
	check("S2 strict masks the DSN password", !summary.includes("s3cret-pw"), summary.includes("«redacted»") ? "redacted" : summary.slice(0, 80));
	check("S2b and keeps user, host and database", summary.includes("postgres://app:") && summary.includes("@db.internal:5432/app"), "shape kept");
	check("S2c the query string is untouched", summary.includes("sslmode=require"));
}

// S3: query tokens go, the rest of the URL stays.
{
	setEnv("PI_COMPACT_MASK", "strict");
	const summary = await summarize(`Fetch ${API}`);
	check("S3 strict masks a query token", !summary.includes("abcd1234efgh5678"), summary.includes("token=«redacted»") ? "redacted" : summary.slice(0, 80));
	check("S3b but keeps the other parameters", summary.includes("x=1"));
}

// S4: a private key body is not context, it is a key.
{
	setEnv("PI_COMPACT_MASK", "strict");
	const summary = await summarize(`Key:\n${PEM}`);
	check("S4 strict drops the private key body", summary.includes("«redacted private key»") && !summary.includes("MIIEowIBAAKCAQEA7"), summary.slice(0, 60));
}

// S5: the recognized key formats are masked in both modes.
{
	setEnv("PI_COMPACT_MASK", undefined);
	const basic = await summarize("token nace_sk_0123456789abcdefXYZ");
	setEnv("PI_COMPACT_MASK", "strict");
	const strict = await summarize("token nace_sk_0123456789abcdefXYZ");
	check("S5 basic still masks a known key format", !basic.includes("0123456789abcdefXYZ"), basic.includes("nace_sk_") ? "prefix kept" : "");
	check("S5b and strict masks it the same way", !strict.includes("0123456789abcdefXYZ"), strict.includes("nace_sk_") ? "prefix kept" : "");
}

// S6: strict does not mangle an ordinary URL.
{
	setEnv("PI_COMPACT_MASK", "strict");
	const url = "https://example.test/docs/path?page=2";
	const summary = await summarize(`See ${url}`);
	check("S6 a URL without credentials is untouched", summary.includes(url), summary.includes("example.test") ? "intact" : summary.slice(0, 80));
}

setEnv("PI_COMPACT_MASK", undefined);
report();
