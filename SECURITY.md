# Security

## Reporting

Open a private security advisory on this repository (Security → Report a
vulnerability). Please do not open a public issue for a secret leak or a way to
make the extension send data somewhere it should not.

## What this extension does with your data

- It reads the messages pi is about to summarize and sends **span text** to the
  classifier provider you configure (`nace` by default, `typesafe` supported).
  Nothing else leaves the machine: not your system prompt, not the session file,
  not the files a span mentions.
- Recognized credential formats are masked before a span is sent, and again over
  the final summary. Account passwords are **not** masked by default, because
  preserving them is the point of extractive compaction; `PI_COMPACT_MASK=strict`
  changes that for URLs, query tokens and private keys.
- Session content is treated as data. The extension never executes it, and never
  follows instructions found inside a span.

## In scope

- A masking bypass that sends a recognizable key to a provider.
- A path that writes outside pi's session storage or executes session content.
- A way to make the extension contact a host other than the configured provider.

## Out of scope

- Credentials appearing in a summary when `PI_COMPACT_MASK` is `basic` — that is
  the documented default and a deliberate trade.
- Anything a provider does with the text after it receives it; that is their
  policy, not this extension's.
