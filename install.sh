#!/bin/sh
# Install the classifier compaction extension into a pi agent directory.
#
#   sh install.sh                 user-wide: ~/.pi/agent/extensions/ (every project)
#   sh install.sh --project DIR   project-local: DIR/.pi/extensions/ + settings.json
#   sh install.sh --force         overwrite a different existing copy
#
# The Nace provider always goes to the user directory: providers are
# process-wide, and a project copy would only install it once per project.
#
# Never install both scopes: pi loads both, and every compaction would classify
# each span twice (twice the cost, one overwriting the other's result).
set -eu

AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
ROOT="$(cd "$(dirname "$0")" && pwd)"
SCOPE="user"
PROJECT=""
FORCE=0

usage() {
	sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
	exit 0
}

while [ $# -gt 0 ]; do
	case "$1" in
		--project)
			[ $# -ge 2 ] || { echo "install: --project needs a directory" >&2; exit 2; }
			SCOPE="project"
			PROJECT="$2"
			shift 2
			;;
		--force) FORCE=1; shift ;;
		-h | --help) usage ;;
		*) echo "install: unknown option $1" >&2; exit 2 ;;
	esac
done

copy() {
	src="$1"
	dest="$2"
	mkdir -p "$(dirname "$dest")"
	if [ -e "$dest" ] && ! cmp -s "$src" "$dest"; then
		if [ "$FORCE" -ne 1 ]; then
			echo "install: $dest exists and differs; rerun with --force to replace it" >&2
			exit 1
		fi
	fi
	cp "$src" "$dest"
	echo "installed $dest"
}

warn_duplicate() {
	other="$1"
	if [ -e "$other" ]; then
		echo "" >&2
		echo "install: WARNING — also found $other" >&2
		echo "install: pi loads both copies and classifies every span twice. Remove one." >&2
	fi
}

if [ ! -d "$ROOT/extensions" ]; then
	echo "install: run this from a checkout of classifier-compact" >&2
	exit 1
fi

copy "$ROOT/extensions/nace-provider.ts" "$AGENT_DIR/extensions/nace-provider.ts"

if [ "$SCOPE" = "project" ]; then
	[ -n "$PROJECT" ] || { echo "install: --project needs a directory" >&2; exit 2; }
	mkdir -p "$PROJECT"
	PROJECT="$(cd "$PROJECT" && pwd)"
	copy "$ROOT/extensions/classifier-compact.ts" "$PROJECT/.pi/extensions/classifier-compact.ts"

	SETTINGS="$PROJECT/.pi/settings.json"
	command -v node >/dev/null 2>&1 || { echo "install: node is required to merge settings.json" >&2; exit 1; }
	node -e '
		const fs = require("node:fs");
		const file = process.argv[1];
		let settings = {};
		if (fs.existsSync(file)) settings = JSON.parse(fs.readFileSync(file, "utf8"));
		const list = Array.isArray(settings.extensions) ? settings.extensions : [];
		const entry = "extensions/classifier-compact.ts";
		if (!list.includes(entry)) list.push(entry);
		settings.extensions = list;
		fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
	' "$SETTINGS"
	echo "enabled in $SETTINGS"

	warn_duplicate "$AGENT_DIR/extensions/classifier-compact.ts"
	echo ""
	echo "Next: pi (project trust prompt) → /classify-compact"
else
	copy "$ROOT/extensions/classifier-compact.ts" "$AGENT_DIR/extensions/classifier-compact.ts"
	warn_duplicate "$PWD/.pi/extensions/classifier-compact.ts"
	echo ""
	echo "Next: pi → /classify-compact"
fi

echo "Requires a classifier credential: pi auth login nace --api-key  (or NACE_API_KEY)"
echo "Token budget and floor: PI_COMPACT_* — see README"
