# classifier-compact

[![test](https://github.com/cbxcvl/classifier-compact/actions/workflows/test.yml/badge.svg)](https://github.com/cbxcvl/classifier-compact/actions/workflows/test.yml)

Classifier-driven context compaction for [pi](https://github.com/earendil-works/pi-coding-agent). Nothing is paraphrased away.

Instead of asking a chat model to summarize the history pi is about to discard, a **decision model** scores every turn on a 0–3 scale ("how much would an engineer resuming this task need this verbatim?") and code spends the budget. Nothing is paraphrased away: the survivors go into the summary exactly as they were written.

Works with any [System One](https://pi.dev/models) classifier:

| Provider | Model | Notes |
|---|---|---|
| Nace | `drex-latest` | default; `extensions/nace-provider.ts` registers it |
| TypeSafe | `jev-latest` | built into pi; `PI_COMPACT_PROVIDER=typesafe` |

## Why a classifier instead of a summarizer

A summarizing LLM rewrites the transcript and loses exactly what matters in engineering work: a password, a `file:line`, an error string, "do not retry psexec". A classifier cannot lose anything — it only ranks. The summary is then *assembled* by code, which is deterministic and auditable.

Real compaction from a 157k-token session with this extension:

```
## Compacted history (Drex-selected)

_3 span(s) selected by Drex (nace/drex-latest), in chronological order. Content below is quoted verbatim, not paraphrased._

## Selected excerpts

### [22:33] 2.95/3
[User]: check the staging database with the credentials we found
[Assistant]: Connection works: analyst:Hunter2! Share \\198.51.100.10\backups holds db.bak ...

### [22:48] 2.48/3
[User]: retry the deploy then
[Assistant]: Failed: STATUS_ACCESS_DENIED. The AV blocked the binary. Do not retry it from here.
```

`"ok, thanks"` and `"You're welcome!"` scored 0.02 and were dropped. The password
survived because nothing rewrote it; an LLM summary would have had to decide
whether to keep it.

## Why a span lost

`PI_COMPACT_DEBUG=1` prints the whole ranking to stderr — every span, its
weight, its size, and the budget arithmetic — without touching the compaction
result. Use it when a summary looks wrong: the ranking *is* the decision, and it
is invisible from the output alone.

## How it decides

1. **Spans** — one per user turn, so a span is a unit of work. Each is clipped to `SPAN_MAX_CHARS` keeping head *and* tail, which is where the request and the outcome live.
2. **Two typed questions per span**, answered by the classifier in a single call:
   - `value`: score 0–3, with a criteria ladder from *noise* to *essential*.
   - `role`: goal / constraint / decision / state / blocker / next_step / noise. Collected for the session audit trail only — the label is soft and the user's own phrasing pulls it toward "goal", so it is kept out of the text the model reads.
3. **One span per time window first** — a session that ran for a day does not summarize into five spans from its last hour. The session is cut into `PI_COMPACT_COVERAGE` windows and the best span of each is taken best-first; the leftover budget is then spent by score, window-blind. A session shorter than 90 minutes collapses to one window, which is exactly the plain ranking. On a real 21-hour session the kept spans moved from `00:51 19:52 19:58 20:19 20:22` to `00:51 04:00 15:48 15:57 20:19 21:49`.
4. **One budget for the whole summary** — the new spans, the spans recovered from the previous summary, and the space reserved for the split-turn prefix and file lists all compete for the same `PI_COMPACT_BUDGET`. The earliest span is always kept: policy lives in code, not in the classifier. When everything already fits, the floor drops to "is this pure chatter", because dropping context when there is room is a pure loss.
5. **Assembly** — kept spans, chronological, verbatim, with `read-files` / `modified-files` appended from pi's file tracking.

### The previous summary is folded in, not copied

That is the difference between compaction and accumulation. Copying the previous summary wholesale makes summaries nest: each round re-embeds the last one, obsolete instructions live forever, and the second compaction of a session compresses worse than the first. Measured on a real 205k-token session:

| | chars | nested summaries | raw API key |
|---|---|---|---|
| copying it (earlier build) | 93.142 | 8 | present |
| folding it (this build) | 58.656 | 3* | masked |

\* headers quoted inside transcript spans are genuine history; none come from the mechanism.

Its sections are split on their `### [hh:mm]` headers, flattened, scored like any other span, and marked `(from an earlier summary)` so you can see what is second-hand. They carry a 0.85 weight: at equal score, fresh history wins the last slot.

### Bearer tokens are masked, passwords are not

`nace_s…0000` — enough to know which key it was, not enough to use it. Masking happens before the span is classified, so the raw token never leaves the machine, and again over the final summary. Account passwords (`analyst:Hunter2!`) are deliberately left intact: they are exactly what this extension exists to preserve.

## Modes

| Mode | Cost | Output |
|---|---|---|
| `extractive` (default) | one classifier call per span | verbatim excerpts |
| `polished` | adds one chat call | the classifier filters, a cheap chat model writes pi's usual structured summary from the *selected* material |
| `off` | none | pi's built-in summarizer |

## Install

Needs pi 1.8 or newer. The tests need Node 22+ (`--experimental-strip-types`).

As a pi package:

```sh
pi install npm:classifier-compact

# or straight from the repository
pi install git:github.com/cbxcvl/classifier-compact@v0.1.0
```

Add `--local` to declare it in the project's `.pi/settings.json` instead of your
personal settings. From a checkout, `pi install .` does the same.

Without the package manager, `install.sh` copies the same two extensions:

```sh
git clone https://github.com/cbxcvl/classifier-compact.git
cd classifier-compact
sh install.sh                 # user-wide: every project
# or
sh install.sh --project ~/src/my-app
```

For a project install it also merges `.pi/settings.json`. Restart pi; project-local resources need [project trust](https://pi.dev/docs/security) (`--approve` covers non-interactive runs).

Store a classifier credential:

```sh
pi auth login nace --api-key      # or: NACE_API_KEY=… pi
```

> `pi auth check --provider nace` reports `provider_not_found`. That command composes providers without loading extensions, so extension-registered providers only resolve inside a session — where they report ready.

**Install one scope only.** pi loads every copy it finds, so a user-wide install plus a project install runs both handlers and classifies each span twice.

Decision models never appear in `/model`. Reach them from [codemode](https://pi.dev/docs/codemode):

```js
const drex = await models.getModelOfType("classifier", "nace", "drex-latest");
```

### Use it

```
/compact            # compaction now, no preview
/classify-compact   # preview in the editor, edit, then write
/tree               # branch summaries go through the classifier too
```

Automatic compaction at pi's threshold needs no action.

## What leaves your machine

Compaction is a network call. Being explicit about it:

- **Sent to the classifier**: the span text only — up to 60 spans per compaction, each clipped to 12,000 characters, after masking and after file bodies that are already on disk are replaced by a marker.
- **Not sent**: your system prompt, your tool definitions, pi's session file, or the files a span mentions.
- **Masked before sending**: `Bearer` tokens, `sk-…`, `ghp_…`, `AKIA…`, `nace_sk_…`, JWTs. `PI_COMPACT_MASK=strict` also masks passwords inside URLs, query tokens and private keys.
- **Not masked by default**: account passwords (`analyst:Hunter2!`) and anything else that does not look like a key. That is deliberate — they are what the extension exists to preserve — but it does mean a span containing a credential is sent to the provider and kept in the summary.
- **`polished` mode** sends the excerpts the classifier already selected to the polish model as well, so two providers see the material.
- **No telemetry.** The extension talks only to the provider you configure.

## Configuration

All optional; every one has a working default. The pre-rename `PI_JEV_COMPACT_*` names still work.

| Variable | Default | Meaning |
|---|---|---|
| `PI_COMPACT_MODE` | `extractive` | `extractive` \| `polished` \| `off` |
| `PI_COMPACT_PROVIDER` | `nace` | classifier provider id |
| `PI_COMPACT_MODEL` | `drex-latest` | classifier model id |
| `PI_COMPACT_BUDGET` | `60000` | verbatim budget for the whole summary, characters |
| `PI_COMPACT_SPAN_CHARS` | `12000` | max characters per span |
| `PI_COMPACT_FLOOR` | `1.8` | keep-score floor, 0–3 |
| `PI_COMPACT_COVERAGE` | `8` | time windows the selection spreads across; `0` = plain ranking |
| `PI_COMPACT_TIMEOUT` | `20000` | ms per classifier call before it is dropped; `0` = wait forever |
| `PI_COMPACT_POLISH_TIMEOUT` | `120000` | ms for the polish completion, which is slower than a classify |
| `PI_COMPACT_POLISH` | `commandcode/deepseek/deepseek-v4.1-flash` | `provider/model` used by `polished`; `commandcode` is an npm provider package, so set this to whatever chat model you actually have |
| `PI_COMPACT_PAYLOAD` | `on` | `on` \| `off`: drop file bodies that are already on disk |
| `PI_COMPACT_MASK` | `basic` | `basic` \| `strict`: also mask URL credentials, query tokens, private keys |

Back to TypeSafe:

```sh
PI_COMPACT_PROVIDER=typesafe PI_COMPACT_MODEL=jev-latest pi
```

The floor transfers between models. Same ten spans, both classifiers:

```
span        jev    drex
goal        2.75   2.48
creds       2.91   2.90
blocker     2.36   2.57
chatter     0.01   0.02
runnable    1.29   1.49
mean        2.09   2.02
```

`tests/calibration.mjs` re-checks this on demand.

## Preview

`/classify-compact` shows the assembled summary in the editor before anything is written:

- **Esc** — nothing is written.
- **Submit** — that exact text is written, edits included.

The implementation detail worth knowing: `ctx.compact()` is fire-and-forget, so the preview is a three-phase state machine. A capture pass runs the normal selection, stashes the draft, and returns `{ cancel: true }`; pi treats that as "Compaction cancelled" and writes nothing. The second pass returns the stashed draft, so approving costs no extra classifier calls.

Two guards make it safe: every early exit during a capture returns `cancel` (a fallback to pi's default would write an unpreviewed summary), and the classifier is wrapped per span so one failed request cannot throw out of the hook — pi catches handler exceptions and runs the default path, which is the same silent write.

## Audit trail

Every compaction stores its evidence in the session file:

```json
{ "classifier": { "provider": "nace", "model": "drex-latest", "mode": "extractive", "spans": 14,
                  "kept": [{ "timestamp": 1796765613401, "origin": "history", "role": "state",
                             "score": 2.12, "chars": 170 }] },
  "readFiles": ["notes.md"], "modifiedFiles": ["agent/tools.go"] }
```

`kept` is what the classifier chose and why, per span, so a bad compaction is reproducible rather than mysterious. `origin` says whether a span came from the transcript or from an earlier summary.

## Tests

```sh
sh tests/run.sh
```

`tests/setup.sh` symlinks the pi release you already have into `./node_modules`; nothing is downloaded. The suite needs Node 22+ (`--experimental-strip-types`).

| Suite | Checks | Covers |
|---|---|---|
| `core` | 27 | span building, classifier failures, NaN/out-of-range scores, span cap, dedupe, budget |
| `contract` | 20 | hook result shape, details serializability, split-turn prefix, preview state machine |
| `bloat` | 43 | summary folding, round-trip fixed point, total budget, weighting, masking, file-list cap, on-disk payload trimming |
| `timeout` | 8 | hung providers, user aborts, the polish deadline |
| `coverage` | 8 | time windows, the short-session no-op, the floor |
| `secrets` | 10 | `basic` vs `strict` masking |
| `modes` | 16 | extractive / polished / off, polish fallbacks, mid-flight abort |
| `integration` | 7 | real API, real scores, real selection |
| `calibration` | 1 | the floor still separates noise from essentials across models |

139 checks. `integration` and `calibration` skip themselves without a credential, so CI needs no secrets.

Secrets come from the environment or `~/.pi/agent/auth.json`; suites that need one skip themselves.

To measure a change against a payload that actually broke, replay a real session:

```sh
node --experimental-strip-types tests/replay.mjs ~/.pi/agent/sessions/<dir>/<session>.jsonl
```

It re-runs the selector over the last compaction in that file and prints what the session stored next to what this build emits.

A third measurement came out of it: 41% of a live summary was `write(content="…")` payloads for files the same summary listed in `<modified-files>` — bytes one `read` restores. `details.classifier.payload` reports how many bodies were dropped and how many characters that saved, so an audit does not have to regex the summary for markers.

A payload is now dropped when the call names a file known to be on disk, or when a clip cut it in half (a fragment with no path is worthless either way), and replaced by a marker that says how many chars went where. Payloads under 600 chars stay: a small edit is the decision itself. Only a `write(`/`edit(` argument counts — a heredoc that merely echoes one is code being quoted, and cutting it would drop text that is not a copy of anything. See [docs/measured.md](docs/measured.md) for the numbers and how to re-run them. On the session that exposed it, six payloads of 33k chars were dropped and the freed budget went into other spans.

Two defects came out of exactly that experiment, both invisible to a single-round test: the `(from an earlier summary)` suffix made the section split fail, so the second round saw one huge span and clipped it in half; and the `_N span(s) selected by…_` note was not recognized as our own, so each round re-imported it as a new span. `Z7` in the bloat suite now asserts the fixed point directly.

## Guarantees

The extension can only improve compaction, never block it. It returns `undefined` — handing the job to pi's built-in summarizer — when the model is not in the catalog, has no credentials, fails on every span, gets aborted, times out, or keeps nothing above the floor.

A provider that stops answering does not hold `/compact` open: every classify call races a deadline (`PI_COMPACT_TIMEOUT`, 20s), and the same race makes your abort take effect immediately rather than when the transport notices.

## Limits

- **60 spans per compaction** (oldest dropped first, including the "always keep the first span" anchor).
- **The goal span may overrun the budget** by at most one clipped span: it is kept on principle, not on score.
- **File lists are capped at 4000 characters** each, with a visible `… +N more`, so a session that touched 300 files cannot own the summary.
- **`polished` is only as good as the polish model**; a failure falls back to the verbatim summary, which is already built.
- **Nace transport is text-only.** Drex is multimodal; images are not sent.
- **Preview needs a TUI.** In `--print`/RPC it compacts directly, still through the classifier.
- **Eight time windows by default** (`PI_COMPACT_COVERAGE`); a session shorter than 90 minutes is ranked plainly, because a window would be noise.
- **`extractive` is a quotation, not a summary.** On a 547k-token session it kept 60k characters of raw transcript — five times the prose a summarizer produced. That is the trade for never losing a string.

## License

MIT
