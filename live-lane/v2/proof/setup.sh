#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
node_modules/.bin/circom2 auction.circom -l node_modules --O2 --r1cs --wasm --sym -o build
if [ "${1:-}" != '--new-dev-setup' ]; then
  # The committed proving key and verifier are paired. Never silently regenerate them.
  test -s auction-devnet.zkey
  test -s verification_key.json
  sha256sum -c SHA256SUMS
  exit
fi
if [ -z "${POWERS_OF_TAU:-}" ]; then
  echo 'Set POWERS_OF_TAU to a separately verified BN254 phase-2 .ptau file (power >= 10).' >&2
  exit 1
fi
test -s "$POWERS_OF_TAU"
mkdir -p setup-work
umask 077
z="node_modules/.bin/snarkjs"
"$z" groth16 setup build/auction.r1cs "$POWERS_OF_TAU" setup-work/auction-0000.zkey
# This is a development-only ceremony. Production needs reviewed multiparty setup.
node --input-type=module - <<'JS'
import {randomBytes} from 'node:crypto';
import {zKey} from 'snarkjs';
await zKey.contribute('setup-work/auction-0000.zkey','auction-devnet.zkey','Lean Lab devnet',randomBytes(64).toString('hex'));
await globalThis.curve_bn128?.terminate();
JS
rm -f setup-work/auction-0000.zkey
"$z" zkey verify build/auction.r1cs "$POWERS_OF_TAU" auction-devnet.zkey
"$z" zkey export verificationkey auction-devnet.zkey verification_key.json
node serialize-key.mjs
node make-fixture.mjs
sha256sum auction-devnet.zkey verification_key.json build/auction_js/auction.wasm > SHA256SUMS
