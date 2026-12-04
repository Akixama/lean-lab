# Live Execution Lane

An opt-in workflow for Solana devnet, with a loopback-only local validator option in the Lean Lab Workbench. This first app is tic-tac-toe. Each move runs the **same SBF game instruction**, from the same board, in patched Lean Client and Lean Lab's LiteSVM (Agave) runner. The coordinator submits a real Solana transaction only if both succeed and agree on the resulting account. A rejection, malformed report or disagreement is not submitted.

A deployed settlement program checks that the correct player and a configured threshold of distinct operators signed the transaction, that it still references the current sequence, and that the board transition is legal. The preview instruction can only write a separate nine-byte scratch account, never the live game account. The initialized policy is immutable: two of two or two/three of three. The demo uses two of two.

## Set up the local demo

1. Install Agave with its SBF build tools and use a **devnet-only** SOL-funded CLI keypair. Build the existing native comparison tools; the Lean Client binary must include `native/leansol-report.patch`, and the other runner is the `lean-lab-agave` binary from `native/Cargo.toml`. See the root README for the Workbench setup.
2. In the root of Lean Lab, build and deploy the settlement program:

   ```sh
   cargo build-sbf --manifest-path live-lane/program/Cargo.toml
   solana program deploy --url devnet --keypair /path/to/devnet-payer.json \
     live-lane/program/target/deploy/lean_lab_live_lane.so
   ```

3. Create a game. This initializes on-chain state, makes separate local player and engine demo keys, and writes a git-ignored `live-lane/local.json`.

   ```sh
   node live-lane/init-game.mjs <program-id> /path/to/devnet-payer.json \
     live-lane/program/target/deploy/lean_lab_live_lane.so \
     /absolute/path/to/leansol /absolute/path/to/lean-lab-agave
   npm start
   ```

4. Open **Live Lane** or `http://localhost:4317/#live-lane`, choose a cell, and check the confirmed devnet transaction. The hosted preview deliberately cannot move or sign. Run `npm test` and `cargo test --manifest-path live-lane/program/Cargo.toml` for the offline checks.

For a local validator instead, deploy with `--url localhost` and run initialization with `LIVE_LANE_CLUSTER=localnet`. There is no mainnet mode.

## Integrate

`sdk.mjs` exposes the versioned game account decoder, initialization and settlement instructions, and receipt comparison. For a local prototype, use `GET /api/live-lane` for the current board and `POST /api/live-lane/move` with `{"cell":4,"sequence":"0"}`. Read the latest sequence before each move; never treat a timeout as proof of failure. For a separately operated game, collect signatures over the **same** transaction message from the player and the required operators before broadcast. The handoff/remote signing protocol is not implemented in this local demo.

The receipt hashes the starting game/sequence/board, exact move, resulting account data and engine build fingerprints. Its digest and signer mask are recorded in the latest game account; historical digests and Solana signatures remain in the transactions. The browser shows the full receipt returned by the local coordinator; archive that JSON separately if you need durable detailed evidence.

## Trust and scope

This is app-level settlement, not validator consensus or a new Solana transaction type. The reference is LiteSVM based on Agave, not a second validator. The demo coordinator keeps both signer keys, so there are **two independent execution engines, not independent operators**. Its fingerprints are operator statements, not on-chain proofs that specific binaries ran. The program protects game state; it does not custody user funds. Do not run the demo coordinator as a public signing service.

Arbitrary app programs, remote operator signing, private inputs, and proof-backed settlement are later milestones, not features of this first lane.

## Runtime smoke checks

After building the SBF program and both engines:

```sh
bin="$PWD/live-lane/program/target/deploy/lean_lab_live_lane.so"
node tests/live-lane-engines.mjs "$bin" /path/to/leansol /path/to/lean-lab-agave
LIVE_LANE_SBF="$bin" cargo test --release --manifest-path native/Cargo.toml \
  --test live_lane_settlement -- --ignored
```

The first runs a real compiled move through Lean Client and LiteSVM. The second executes signed settlement transactions in LiteSVM and checks that an insufficient quorum and a stale sequence leave the game unchanged. Neither test claims a public devnet transaction.
