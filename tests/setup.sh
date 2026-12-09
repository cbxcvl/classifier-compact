#!/bin/sh
# Link the installed pi packages into ./node_modules so the tests can import
# the extension under test with plain node. Nothing is installed from the
# network; the symlinks point at the pi release that is already running.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# CI installs the packages from npm; if they are already there, nothing to link.
if [ -d "$ROOT/node_modules/@earendil-works/pi-ai" ] && [ -d "$ROOT/node_modules/@earendil-works/pi-coding-agent" ]; then
	echo "setup: using the packages already in node_modules"
	exit 0
fi

AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
RELEASES="$AGENT_DIR/install/releases"

VERSION="$(cat "$AGENT_DIR/install/current-version" 2>/dev/null || true)"
if [ -z "$VERSION" ] || [ ! -d "$RELEASES/$VERSION/node_modules" ]; then
	VERSION="$(ls -1 "$RELEASES" 2>/dev/null | sort -V | tail -1 || true)"
fi
if [ -z "$VERSION" ]; then
	echo "setup: no pi installation found under $RELEASES" >&2
	echo "setup: set PI_AGENT_DIR to your agent directory" >&2
	exit 1
fi

NODE_MODULES="$RELEASES/$VERSION/node_modules"

mkdir -p "$ROOT/node_modules/@earendil-works"
for package in pi-ai pi-coding-agent; do
	if [ ! -d "$NODE_MODULES/@earendil-works/$package" ]; then
		echo "setup: missing $NODE_MODULES/@earendil-works/$package" >&2
		exit 1
	fi
	ln -sfn "$NODE_MODULES/@earendil-works/$package" "$ROOT/node_modules/@earendil-works/$package"
done

echo "setup: linked pi $VERSION"
