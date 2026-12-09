#!/bin/sh
# Run the whole battery. Integration and calibration skip themselves when no
# credential is available.
set -eu

cd "$(dirname "$0")/.."
sh tests/setup.sh

NODE="${NODE:-node}"
TS="--experimental-strip-types"

run() {
	label="$1"
	shift
	printf '\n=== %s ===\n' "$label"
	"$@" || exit 1
}

run "core" "$NODE" $TS tests/core.test.mjs
run "contract" "$NODE" $TS tests/contract.test.mjs
run "bloat" "$NODE" $TS tests/bloat.test.mjs
run "timeout" "$NODE" $TS tests/timeout.test.mjs
run "coverage" "$NODE" $TS tests/coverage.test.mjs
run "secrets" "$NODE" $TS tests/secrets.test.mjs
run "modes: extractive" "$NODE" $TS tests/modes.test.mjs
run "modes: polished" env PI_COMPACT_MODE=polished "$NODE" $TS tests/modes.test.mjs
run "modes: off" env PI_COMPACT_MODE=off "$NODE" $TS tests/modes.test.mjs
run "integration (real API)" "$NODE" $TS tests/integration.test.mjs
run "calibration" "$NODE" $TS tests/calibration.mjs

printf '\nall suites passed\n'
