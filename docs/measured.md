# Measured, not assumed

Every number in the README came from a session that was already broken in a
particular way, and the fix was written after looking at the data, not before.
This page keeps the raw measurements so the next person can re-run them instead
of trusting the prose.

## The session that produced the design

A live pi session (`01a25792`) compacted four times while the extension was
being written. The summary sizes are the whole argument:

| round | written at | chars | spans | raw key leaked | nested summaries |
|---|---|---|---|---|---|
| 1 | 21:56 | 24,225 | 2/3 | no | 4 |
| 2 | 22:54 | 93,122 | 6/8 | **yes** | **8** |
| 3 | 00:12 | 57,801 | 8/19 | no | 6 |
| 4 | 00:17 | 57,467 | 10/10 | no | 2 |

Round 2 is why the project exists. `previousSummary` was appended to the new
spans instead of being folded into them, so each round multiplied: 24k became
93k, and the 93k one carried a provider key in clear because masking ran only
over freshly serialized messages, never over the inherited summary.

Round 3 and 4 are after the fold, the budget, and the masking pass. The size
stops moving and the key is masked.

## The round-trip that found two more defects

Feeding the output back in as the next `previousSummary` is not the same test as
replaying one round, and it is the one that matters:

```
stored build:  24,227 -> 93,142 (+284%)   and still climbing
fixed build:   24,089 -> 34,961 -> 34,808 -> 34,808
```

Rounds 3 and 4 are byte-identical. Both defects found this way were invisible to
a single-round test:

- the section split required a header line to end at `/3`, but we emit
  `### [hh:mm] 2.90/3 (from an earlier summary)`; round two therefore saw **one**
  huge headerless span and clipped it from 24k to 12k in silence — the summary
  got smaller and looked better while losing half its content;
- our own `_N span(s) selected by …_` note was not recognized as machine-written,
  so every round re-imported it as a new span: +171 chars per round, forever.

## The payload measurement

Of that 57k summary, 41% was `write(content="…")` bodies for files the same
summary listed in `<modified-files>` — bytes a single `read` restores. The
classifier cannot see that: it is handed the clipped span, never the file list.

After the trimming rule:

| round | before | with fileOps | without fileOps | payloads dropped |
|---|---|---|---|---|
| 1 (latest) | 57,470 | 51,008 | 51,008 | 1 fragment, 6,374 chars |
| 2 | 57,804 | 60,465 | 60,225 | 1, 7,366 chars |
| 3 | 93,142 | 59,363 | 58,656 | 6, 33,061 chars |

Round 3 is the instructive one: 33k of payload dropped and the summary came out
*707 chars larger*. That is not a regression. The budget is 60k and it was
refilled with other spans, which is what a budget is for. The trimming changes
what the budget buys, `PI_COMPACT_BUDGET` changes how much there is.

## End to end, in a real pi process

The numbers above come from the selector fed by a script. The hook itself was
checked by resuming a copy of a live session in a fresh `pi` (`--mode rpc`,
`compact`) and reading the entry it wrote:

```
success: true
tokensBefore 96,392 -> estimated 57,974
summary 56,337 chars, 12 spans, no raw key, masked key present
```

One real trim in that summary: a 6,374-char fragment whose body an earlier clip
had cut in half. Nothing else was touched, and the newest work was not
summarized at all: pi keeps the tail of the session verbatim, so a file written
in the last ~30 entries is trimmed one round later, not in the round that wrote
it. That is worth knowing before blaming the trimmer for a payload that is still
there.

The path-named rule is verified where it can be: replaying the round that had
nine intact `write` calls drops six payloads (33,061 chars) and all six named
paths exist on disk at the moment of the measurement.

## The three modes on the same input

One session (1,618 entries, `tokensBefore` 547,544), summarized three ways. Same
tail kept by pi (~108.5k chars) in all three, so the comparison is the summary:

| mode | summary | resume cost |
|---|---|---|
| `extractive` (Drex) | 60,311 chars, 6 spans verbatim | ~42.2k tokens |
| `polished` (Drex + deepseek-flash) | 17,420 chars of prose | ~31.5k tokens |
| pi's default summarizer | 12,329 chars of prose | ~30.2k tokens |

The extractive summary is five times the prose one and mostly raw tool calls; it
is also the only one that keeps exact strings. The polish pass needs its own
deadline (`PI_COMPACT_POLISH_TIMEOUT`, 120s): one completion over ~60k chars of
excerpts does not fit the classifier's 20s.

Both prose paths lose the same things the selection never had — in this run the
SMB credential and the AV block were in spans the budget dropped, so no summary
could quote them.

## How to reproduce

```bash
# one suite run, no network except the integration block (self-skips without a key)
sh tests/run.sh

# replay a real session's last compaction, and the two before it
node --experimental-strip-types tests/replay.mjs ~/.pi/agent/sessions/--path--/session.jsonl 1
node --experimental-strip-types tests/replay.mjs ~/.pi/agent/sessions/--path--/session.jsonl 3

# isolate the payload trimming: same input, file list zeroed
REPLAY_NO_FILEOPS=1 node --experimental-strip-types tests/replay.mjs … 3

# keep the emitted summary for inspection
REPLAY_DUMP=/tmp/summary.md node --experimental-strip-types tests/replay.mjs … 3
```

The replay reads the session file, rebuilds `fileOps` from the tool calls in the
slice, calls the real classifier, and prints the stored summary next to what the
current build emits. It writes nothing.

## What is still not measured

- **A long-running session under the fixed build.** The four rounds above span
  forty minutes of heavy work. A full day would say more about the floor.
- **Classifier drift.** The calibration check compares noise against essentials
  for two models; it does not tell you whether a model keeps its scale over
  months.
- **Token accounting.** The budget is in characters, the context window is in
  tokens, and the ratio is whatever the transcript happens to be. A tool-heavy
  session spends more tokens per char than prose does.
