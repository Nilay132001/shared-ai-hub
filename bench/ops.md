# Fast-path operation benchmark

n = 1000 per cell unless stated; times in ms; nearest-rank percentiles.

| Cell | Mode | Conc. | n | p50 | p95 | p99 | max | Status | Fallback / note |
|---|---|---|---|---|---|---|---|---|---|
| guard decide: simple | warm | 1 | 1000 | 0.093 | 0.104 | 0.122 | 0.182 | ok |  |
| guard decide: simple | warm | 10 | 1000 | 0.244 | 0.297 | 0.367 | 0.695 | ok |  |
| guard decide: simple | warm | 50 | 1000 | 0.27 | 0.327 | 0.389 | 1.172 | ok |  |
| guard decide: sh -c nested | warm | 1 | 1000 | 0.516 | 0.569 | 0.608 | 0.722 | ok |  |
| guard decide: sh -c nested | warm | 10 | 1000 | 1.328 | 1.447 | 1.529 | 3.903 | ok |  |
| guard decide: sh -c nested | warm | 50 | 1000 | 1.465 | 1.66 | 2.886 | 4.996 | ok |  |
| guard decide: 4 KB command | warm | 1 | 1000 | 0.53 | 0.567 | 0.59 | 0.619 | ok |  |
| guard decide: 4 KB command | warm | 10 | 1000 | 1.081 | 1.238 | 1.345 | 1.679 | ok |  |
| guard decide: 4 KB command | warm | 50 | 1000 | 1.265 | 1.4 | 1.513 | 3.942 | ok |  |
| guard decide: 4 KB of distinct words | warm | 1 | 1000 | 23.29 | 23.837 | 24.124 | 29.625 | ok |  |
| guard decide: 4 KB of distinct words | warm | 10 | 1000 | 53.314 | 55.427 | 57.391 | 59.197 | over-50ms | deny (fail closed for deny/risky classes) and log |
| guard decide: 4 KB of distinct words | warm | 50 | 1000 | 63.619 | 68.238 | 72.299 | 75.409 | over-50ms | deny (fail closed for deny/risky classes) and log |
| restricted-path deny: simple | warm | 1 | 1000 | 0.087 | 0.092 | 0.102 | 0.124 | ok |  |
| restricted-path deny: simple | warm | 10 | 1000 | 0.198 | 0.231 | 0.251 | 0.856 | ok |  |
| restricted-path deny: simple | warm | 50 | 1000 | 0.24 | 0.273 | 0.309 | 2.801 | ok |  |
| restricted-path deny: nested shell reader | warm | 1 | 1000 | 0.203 | 0.213 | 0.231 | 0.251 | ok |  |
| restricted-path deny: nested shell reader | warm | 10 | 1000 | 0.437 | 0.508 | 0.604 | 1.988 | ok |  |
| restricted-path deny: nested shell reader | warm | 50 | 1000 | 0.514 | 0.568 | 0.63 | 1.461 | ok |  |
| policy load | warm | 1 | 1000 | 0.032 | 0.037 | 0.051 | 0.158 | ok |  |
| policy load | warm | 10 | 1000 | 0.101 | 0.152 | 0.172 | 0.351 | ok |  |
| policy load | warm | 50 | 1000 | 0.134 | 0.21 | 0.262 | 0.323 | ok |  |
| policy load | cold | 1 | 1000 | 0.139 | 0.188 | 0.204 | 0.483 | ok | cold = right after a rewrite; the OS file cache is not purged (needs sudo purge) |
| lease read | warm | 1 | 1000 | 0.013 | 0.014 | 0.017 | 0.055 | ok |  |
| edit-gate check | warm | 1 | 1000 | 0.026 | 0.028 | 0.033 | 0.051 | ok |  |
| lease read | warm | 10 | 1000 | 0.074 | 0.12 | 0.16 | 0.28 | ok |  |
| edit-gate check | warm | 10 | 1000 | 0.126 | 0.178 | 0.218 | 0.335 | ok |  |
| lease read | warm | 50 | 1000 | 0.12 | 0.182 | 0.22 | 0.39 | ok |  |
| edit-gate check | warm | 50 | 1000 | 0.184 | 0.25 | 0.311 | 0.377 | ok |  |
| stale-view hash 1 KB | warm | 1 | 1000 | 0.039 | 0.043 | 0.05 | 0.157 | ok |  |
| stale-view hash 1 KB | warm | 10 | 1000 | 0.162 | 0.224 | 0.292 | 0.493 | ok |  |
| stale-view hash 1 KB | warm | 50 | 1000 | 0.223 | 0.299 | 0.337 | 0.664 | ok |  |
| stale-view hash 1 MB | warm | 1 | 1000 | 0.353 | 0.377 | 0.389 | 0.524 | ok |  |
| stale-view hash 1 MB | warm | 10 | 1000 | 0.448 | 0.518 | 0.674 | 0.97 | ok |  |
| stale-view hash 1 MB | warm | 50 | 1000 | 0.551 | 0.677 | 0.748 | 1.027 | ok |  |
| stale-view hash 5 MB | warm | 1 | 200 | 1.642 | 1.7 | 1.718 | 1.795 | ok |  |
| stale-view hash 5 MB | warm | 10 | 200 | 1.906 | 2.136 | 2.239 | 2.329 | ok |  |
| stale-view hash 5 MB | warm | 50 | 200 | 2.011 | 2.325 | 2.504 | 2.847 | ok |  |
| APFS clone 1 KB | warm | 1 | 300 | 0.214 | 0.329 | 0.357 | 0.439 | ok |  |
| APFS clone 1 KB | warm | 10 | 300 | 1.257 | 1.624 | 1.773 | 2.024 | ok |  |
| APFS clone 1 KB | warm | 50 | 300 | 2.23 | 2.929 | 3.305 | 3.366 | ok |  |
| agent identity (proc_pidinfo walk) | warm | 1 | 1000 | 0.0 | 0.0 | 0.0 | 0.004 | ok |  |
| agent identity (proc_pidinfo walk) | warm | 10 | 1000 | 0.001 | 0.001 | 0.002 | 0.01 | ok |  |
| agent identity (proc_pidinfo walk) | warm | 50 | 1000 | 0.001 | 0.001 | 0.002 | 0.009 | ok |  |
| seen file load (2 000 entries) | warm | 1 | 300 | 3.035 | 3.137 | 3.175 | 3.27 | ok |  |
| seen file record (2 000 entries) | warm | 1 | 300 | 6.413 | 6.594 | 6.678 | 6.924 | ok |  |
| guard decide: 100 KB command (word cap) | warm | 1 | 200 | 0.816 | 0.865 | 0.898 | 1.002 | ok |  |
| spool append | warm | 1 | 1000 | 0.018 | 0.03 | 0.037 | 1.016 | ok |  |
| spool append | warm | 10 | 1000 | 0.059 | 0.124 | 0.189 | 0.25 | ok |  |
| spool append | warm | 50 | 1000 | 0.098 | 0.208 | 0.289 | 0.343 | ok |  |
| packet emit 1 KB | warm | 1 | 300 | 0.017 | 0.021 | 0.025 | 0.212 | ok |  |
| packet emit 1 KB | warm | 10 | 300 | 0.072 | 0.122 | 0.136 | 0.178 | ok |  |
| packet emit 1 KB | warm | 50 | 300 | 0.114 | 0.167 | 0.213 | 0.26 | ok |  |
| packet emit 64 KB | warm | 1 | 300 | 0.143 | 0.159 | 0.165 | 0.172 | ok |  |
| packet emit 64 KB | warm | 10 | 300 | 0.186 | 0.246 | 0.292 | 0.39 | ok |  |
| packet emit 64 KB | warm | 50 | 300 | 0.219 | 0.294 | 0.357 | 0.394 | ok |  |
| packet emit 1 MB (over cap, rejected) | warm | 1 | 300 | 0.009 | 0.009 | 0.016 | 0.026 | ok |  |
| packet emit 1 MB (over cap, rejected) | warm | 10 | 300 | 0.058 | 0.086 | 0.1 | 0.124 | ok |  |
| packet emit 1 MB (over cap, rejected) | warm | 50 | 300 | 0.095 | 0.124 | 0.144 | 0.168 | ok |  |
| end-to-end claude SessionStart | cold | 1 | 1 | 5.039 | 5.039 | 5.039 | 5.039 | ok | first call after build (n = 1); later rows are warm |
| end-to-end claude SessionStart | warm | 1 | 1000 | 2.839 | 3.096 | 3.376 | 3.792 | ok |  |
| end-to-end claude SessionStart | warm | 10 | 1000 | 4.481 | 5.062 | 5.278 | 5.624 | ok |  |
| end-to-end claude SessionStart | warm | 50 | 1000 | 8.221 | 12.742 | 13.41 | 14.038 | ok |  |
| end-to-end claude UserPromptSubmit | cold | 1 | 1 | 3.351 | 3.351 | 3.351 | 3.351 | ok | first call of this event type (n = 1) |
| end-to-end claude UserPromptSubmit | warm | 1 | 1000 | 2.817 | 3.113 | 3.396 | 5.702 | ok |  |
| end-to-end claude UserPromptSubmit | warm | 10 | 1000 | 4.434 | 4.978 | 5.191 | 5.723 | ok |  |
| end-to-end claude UserPromptSubmit | warm | 50 | 1000 | 8.166 | 12.867 | 13.302 | 13.685 | ok |  |
| end-to-end claude PreToolUse Bash | cold | 1 | 1 | 3.567 | 3.567 | 3.567 | 3.567 | ok | first call of this event type (n = 1) |
| end-to-end claude PreToolUse Bash | warm | 1 | 1000 | 3.002 | 3.248 | 3.436 | 3.702 | ok |  |
| end-to-end claude PreToolUse Bash | warm | 10 | 1000 | 4.694 | 5.294 | 5.488 | 5.75 | ok |  |
| end-to-end claude PreToolUse Bash | warm | 50 | 1000 | 8.856 | 13.327 | 13.821 | 14.202 | ok |  |
| end-to-end claude PreToolUse Edit | cold | 1 | 1 | 4.209 | 4.209 | 4.209 | 4.209 | ok | first call of this event type (n = 1) |
| end-to-end claude PreToolUse Edit | warm | 1 | 1000 | 3.459 | 3.764 | 3.927 | 4.278 | ok |  |
| end-to-end claude PreToolUse Edit | warm | 10 | 1000 | 6.102 | 6.802 | 7.05 | 7.499 | ok |  |
| end-to-end claude PreToolUse Edit | warm | 50 | 1000 | 11.096 | 16.192 | 17.188 | 18.016 | ok |  |
| end-to-end claude PreToolUse Edit of a 5 MB file (hash + clone) | cold | 1 | 1 | 6.509 | 6.509 | 6.509 | 6.509 | ok | first call of this event type (n = 1) |
| end-to-end claude PreToolUse Edit of a 5 MB file (hash + clone) | warm | 1 | 1000 | 5.45 | 6.055 | 6.507 | 7.015 | ok |  |
| end-to-end claude PreToolUse Edit of a 5 MB file (hash + clone) | warm | 10 | 1000 | 8.307 | 9.09 | 9.616 | 12.783 | ok |  |
| end-to-end claude PreToolUse Edit of a 5 MB file (hash + clone) | warm | 50 | 1000 | 14.696 | 19.932 | 21.648 | 22.767 | ok |  |
| end-to-end claude PostToolUse Read | cold | 1 | 1 | 4.425 | 4.425 | 4.425 | 4.425 | ok | first call of this event type (n = 1) |
| end-to-end claude PostToolUse Read | warm | 1 | 1000 | 3.463 | 3.783 | 3.937 | 4.113 | ok |  |
| end-to-end claude PostToolUse Read | warm | 10 | 1000 | 6.271 | 8.144 | 8.45 | 9.673 | ok |  |
| end-to-end claude PostToolUse Read | warm | 50 | 1000 | 13.046 | 23.599 | 26.122 | 27.975 | ok |  |
| end-to-end claude Stop | cold | 1 | 1 | 4.111 | 4.111 | 4.111 | 4.111 | ok | first call of this event type (n = 1) |
| end-to-end claude Stop | warm | 1 | 1000 | 2.807 | 3.051 | 3.197 | 3.358 | ok |  |
| end-to-end claude Stop | warm | 10 | 1000 | 4.427 | 4.947 | 5.198 | 5.376 | ok |  |
| end-to-end claude Stop | warm | 50 | 1000 | 7.876 | 12.75 | 13.422 | 14.071 | ok |  |
| end-to-end claude SessionEnd | cold | 1 | 1 | 3.813 | 3.813 | 3.813 | 3.813 | ok | first call of this event type (n = 1) |
| end-to-end claude SessionEnd | warm | 1 | 1000 | 2.814 | 3.09 | 3.273 | 9.162 | ok |  |
| end-to-end claude SessionEnd | warm | 10 | 1000 | 4.415 | 4.991 | 5.273 | 5.562 | ok |  |
| end-to-end claude SessionEnd | warm | 50 | 1000 | 7.847 | 12.848 | 13.37 | 13.907 | ok |  |
| end-to-end codex SessionStart | cold | 1 | 1 | 3.522 | 3.522 | 3.522 | 3.522 | ok | first call of this event type (n = 1) |
| end-to-end codex SessionStart | warm | 1 | 1000 | 2.833 | 3.099 | 4.626 | 7.652 | ok |  |
| end-to-end codex SessionStart | warm | 10 | 1000 | 4.465 | 5.002 | 5.218 | 5.555 | ok |  |
| end-to-end codex SessionStart | warm | 50 | 1000 | 7.837 | 13.339 | 13.791 | 14.143 | ok |  |
| end-to-end codex PreToolUse Bash | cold | 1 | 1 | 3.623 | 3.623 | 3.623 | 3.623 | ok | first call of this event type (n = 1) |
| end-to-end codex PreToolUse Bash | warm | 1 | 1000 | 3.111 | 3.384 | 3.608 | 4.123 | ok |  |
| end-to-end codex PreToolUse Bash | warm | 10 | 1000 | 4.838 | 5.465 | 5.64 | 5.975 | ok |  |
| end-to-end codex PreToolUse Bash | warm | 50 | 1000 | 8.851 | 13.479 | 14.3 | 15.039 | ok |  |
| end-to-end codex PostToolUse Bash | cold | 1 | 1 | 4.152 | 4.152 | 4.152 | 4.152 | ok | first call of this event type (n = 1) |
| end-to-end codex PostToolUse Bash | warm | 1 | 1000 | 3.345 | 3.696 | 6.328 | 10.907 | ok |  |
| end-to-end codex PostToolUse Bash | warm | 10 | 1000 | 6.379 | 8.225 | 9.648 | 12.277 | ok |  |
| end-to-end codex PostToolUse Bash | warm | 50 | 1000 | 13.021 | 22.78 | 25.401 | 27.535 | ok |  |
| end-to-end codex PreModelRequest | cold | 1 | 1 | 4.102 | 4.102 | 4.102 | 4.102 | ok | first call of this event type (n = 1) |
| end-to-end codex PreModelRequest | warm | 1 | 1000 | 2.823 | 3.087 | 3.276 | 5.679 | ok |  |
| end-to-end codex PreModelRequest | warm | 10 | 1000 | 4.427 | 4.935 | 5.221 | 5.413 | ok |  |
| end-to-end codex PreModelRequest | warm | 50 | 1000 | 8.021 | 12.732 | 13.156 | 13.6 | ok |  |
| end-to-end codex PostModelRequest | cold | 1 | 1 | 3.264 | 3.264 | 3.264 | 3.264 | ok | first call of this event type (n = 1) |
| end-to-end codex PostModelRequest | warm | 1 | 1000 | 2.876 | 3.279 | 3.455 | 3.727 | ok |  |
| end-to-end codex PostModelRequest | warm | 10 | 1000 | 4.471 | 5.037 | 5.294 | 5.651 | ok |  |
| end-to-end codex PostModelRequest | warm | 50 | 1000 | 8.094 | 12.858 | 13.661 | 14.072 | ok |  |
| disk pressure 95 % full (all operations) | warm | 1 | 0 | 0.0 | 0.0 | 0.0 | 0.0 | not-run | needs a dedicated small disk image created only with Nilay's approval |
| disk pressure 100 % full (all operations) | warm | 1 | 0 | 0.0 | 0.0 | 0.0 | 0.0 | not-run | needs a dedicated small disk image created only with Nilay's approval |
| risky-command synchronous snapshot (target 1.5 s p99) | warm | 1 | 0 | 0.0 | 0.0 | 0.0 | 0.0 | not-run | needs the M6 snapshot engine (Task 6.2); M2 denies risky commands |
| stale-view hash 50 MB, APFS clone 100 MB and 1 GB | warm | 1 | 0 | 0.0 | 0.0 | 0.0 | 0.0 | not-run | --quick run |

## Cells over 50 ms p99 (2)

- guard decide: 4 KB of distinct words, warm, concurrency 10: p99 57.391 ms — fallback: deny (fail closed for deny/risky classes) and log
- guard decide: 4 KB of distinct words, warm, concurrency 50: p99 72.299 ms — fallback: deny (fail closed for deny/risky classes) and log

## Not run

- disk pressure 95 % full (all operations): needs a dedicated small disk image created only with Nilay's approval
- disk pressure 100 % full (all operations): needs a dedicated small disk image created only with Nilay's approval
- risky-command synchronous snapshot (target 1.5 s p99): needs the M6 snapshot engine (Task 6.2); M2 denies risky commands
- stale-view hash 50 MB, APFS clone 100 MB and 1 GB: --quick run
