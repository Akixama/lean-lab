# Sealed-bid winner proof (devnet)

The proof checks that both commitments open to unsigned 32-bit bids and that the published winner has the high bid. A tie goes to A. Neither bid nor its salt is a public input. The coordinator building the two-input proof **does see both openings**; this is privacy from chain observers, not MPC or operator privacy. Both openings must be available to settle. Use a fresh salt for every bid and every auction. Do not use this demo with real funds.

Commitments are BN254 Poseidon over `[LEAN_LAB_AUCTION_V1, bid, salt]` using circomlib. The Rust verifier binds the three public signals in circuit order (winner, commitment A, commitment B) and executes the Groth16 equation with Solana's BN254 syscalls. The app must check both commitments against the auction state and bind the expected winner and next state before writing to chain. The verifying key is compiled into the program, not supplied by the submitter.

## Build and test

```sh
npm ci --prefix live-lane/v2/proof
npm run --prefix live-lane/v2/proof setup
npm test --prefix live-lane/v2/proof
cargo test --manifest-path live-lane/program/Cargo.toml auction_proof
```

Setup compiles the witness WASM with the pinned Circom package and checks it and the committed keys against `SHA256SUMS`. It does **not** regenerate the proving key. The compact `auction-devnet.zkey` and `verification_key.json` match the Rust verifier. The small binary test fixture uses synthetic bids and contains commitments, winner, and a proof only. Scripts require Bash and `sha256sum`.

The devnet circuit used the [iden3 listed phase-2 prepared powers-of-tau](https://github.com/iden3/snarkjs#7-prepare-phase-2) (power 10, BLAKE2b-512 `6cfeb8cda92453099d20120bdd0e8a5c4e7706c2da9a8f09ccc157ed2464d921fd0437fb70db42104769efd7d6f3c1f964bcf448c455eab6f6c7d863e88a5849`) and one local development contribution. Verification against the circuit and transcript passed. This is an unaudited devnet-only ceremony. Production requires independent audit, a multiparty circuit-specific ceremony and re-deployment of the matching verifier.

Only use `POWERS_OF_TAU=/path/to/verified.ptau bash live-lane/v2/proof/setup.sh --new-dev-setup` for deliberate key rotation. It replaces the proving key, regenerates the Rust verifier constants and test fixture, and requires deploying a program with the corresponding new verification key.
