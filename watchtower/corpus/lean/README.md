# Lean-compiled programs

sBPF v3 binaries compiled from the lean-svm examples (Apache-2.0, see `public/examples/LICENSE`) by the lean-svm compiler at `25e5445`. Watchtower runs them in the `programs` suite on every runtime commit, with generic inputs, so each runtime is also checked on real compiler output.

| File | Example | Bytes |
|---|---|---|
| `counter.so` | Counter | 1,256 |
| `hashcheck.so` | HashCheck | 1,304 |
| `vault.so` | Vault | 1,952 |
| `compilerregression.so` | CompilerRegression | 2,824 |
| `amm.so` | Amm | 11,136 |

Any `.so` placed in `watchtower/corpus/` (or a subfolder) is picked up the same way.
