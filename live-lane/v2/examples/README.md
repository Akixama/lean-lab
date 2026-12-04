# Plug an application into the Live Lane

Application authors opt in by registering a state account, the SHA-256 of an
exact SBF transition binary, an authority, and a threshold of two or three
distinct operators. This is not a wrapper for arbitrary deployed Solana
programs. An adapter must implement the isolated transition ABI below:

- The app receives exactly one writable, app-owned scratch account containing
  1–96 bytes of public state. At runtime the synthetic account name is
  `live-lane-app` and it starts with 10,000,000 virtual lamports.
- The instruction data is the application's action, up to 256 bytes.
- Return an error or update only the scratch data, preserving its byte length,
  owner, and lamports. Keep behavior deterministic under both Lean Client and
  LiteSVM; don't use clocks, random values, external accounts or independent
  sources of mutable state.
- The same registered program bytes and input run in both engines. They must
  both succeed and produce exactly the same valid scratch account. State that
  comes back from an error or malformed report is not eligible for settlement.
- The runtime receipt binds the app address, expected sequence, binary SHA-256,
  public input/action, both engine build fingerprints and resulting state.
  Operators and the application authority must sign the actual settlement
  transaction. Signatures authorize state changes; they do not prove that remote
  signers ran the advertised binaries. Use only operators you trust for this
  mode. The sealed-auction path is a separate, proof-verified app policy.

## Example: public u64 counter

The state is one eight-byte unsigned integer in little endian. An action is
one eight-byte delta in the same format. Overflow rejects without a state change.

Build the SBF example from the repository root:

```sh
cargo build-sbf --manifest-path live-lane/v2/examples/counter/Cargo.toml
```

Run it against the actual patched Lean Client and the repository's LiteSVM
runner:

```sh
LIVE_LANE_V2_COUNTER_ELF="$PWD/live-lane/v2/examples/counter/target/deploy/lean_lab_app_counter.so" \
LEANSOL_BIN=/absolute/path/to/patched/leansol \
LEAN_LAB_AGAVE_RUNNER=/absolute/path/to/lean-lab-agave \
node --test tests/live-lane-v2-sdk.test.mjs
```

For another app use `initAppInstruction()` to register your transition (make
the app account in the same transaction), `decodeApp()` to read a confirmed
snapshot, `runAppEngines()` to compute the next state, and
`settleAppInstruction()` after an agreed result. Sign with the application
authority and the registered quorum. An old expected sequence cannot overwrite
a newer state.
