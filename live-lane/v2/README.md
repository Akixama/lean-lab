# Live Lane V2

V2 adds two opt-in settlement modes to the Lean Lab Workbench. It can be deployed under a **new program address**, without upgrading the V1 devnet demo or migrating its game state.

- **App execution:** register a program binary fingerprint, state size, authority, and an operator policy. Lean Client and LiteSVM run the same compiled app instruction from the same state. When they agree, the authority and the configured quorum sign the new state. The router checks the current sequence and saves the new state and receipt digest. The counter is a separate compiled app, not a hard-coded router action. See the [app ABI and examples](examples/README.md).
- **Private, proof-backed execution:** a sealed-bid auction commits two salted bid hashes, with signatures from both demo participants. Neither the bid nor the salt is placed on-chain. The prover submits a Groth16 proof that the winner follows from the two committed 32-bit bids; ties go to A. The on-chain verifier checks the proof against the stored commitments and records only the winner. Settlement does not require or trust an operator signature attesting to the result. The payer still signs the outer transaction to pay its fees.

The modes are different: generic applications use quorum attestation, not a universal ZK proof. The sealed-bid circuit is a separate, supported rule. The shared demo coordinator can see both bids and holds local demo signer keys; these are private from public observers, not from its operator. This is not a production auction, a payment app, or a production trusted setup. The demo does not custody bidder funds. Private witness values live only in the local coordinator; an unfinished demo auction cannot be proved by it after restart or the 30-minute expiry.

## Run it locally or on devnet

Use the [V1 native Workbench prerequisites](../README.md) to build the patched Lean Client and LiteSVM runners, then:

```sh
npm ci --prefix live-lane/v2/proof
npm run --prefix live-lane/v2/proof setup
cargo build-sbf --manifest-path live-lane/program/Cargo.toml
cargo build-sbf --manifest-path live-lane/v2/examples/counter/Cargo.toml
```

See [proof setup](proof/README.md) before building if the matching demo proving artifacts are not installed. A new trusted setup also changes the embedded verifying key, so rebuild and deploy under a new address instead of mixing differently generated keys. Use test SOL only.

```sh
lane="$PWD/live-lane/program/target/deploy/lean_lab_live_lane.so"
counter="$PWD/live-lane/v2/examples/counter/target/deploy/lean_lab_app_counter.so"
solana program deploy --use-rpc --url devnet --keypair /path/devnet-only-payer.json "$lane"
node live-lane/v2/configure.mjs <V2-program-id> /path/devnet-only-payer.json \
  "$counter" /path/to/leansol /path/to/lean-lab-agave
npm start
```

Open [Live Lane V2](http://localhost:4317/#live-lane-v2). Create the Counter app, add an amount, then separately seal two synthetic bids and prove the result. Run `node live-lane/v2/smoke.mjs` to exercise both flows from the CLI. For a loopback validator, deploy with its local RPC URL, and use `LIVE_LANE_CLUSTER=localnet` (optionally set `LIVE_LANE_RPC`); the coordinator does not support mainnet.

The hosted preview never accepts bids or signs transactions. Do not expose the local endpoint publicly or transfer mainnet funds. Keep `live-lane/v2/local.json` and its private data directory out of Git.
