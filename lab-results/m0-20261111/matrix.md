# Hook compatibility matrix

Versions: claude 2.1.296 (Claude Code); codex codex-cli 0.167.0-alpha.4.1; cursor not run

## Hook status (unsupported · confirmed · confirmed-missing-fields · config-error · untriggered · not-exercised)

| Event | claude | codex | cursor |
|---|---|---|---|
| Interrupt | — | config-error | — |
| PermissionDenied | not-exercised | — | — |
| PermissionRequest | — | config-error | — |
| PostModelRequest | — | config-error | — |
| PostToolUse | not-exercised | config-error | — |
| PostToolUseFailure | not-exercised | — | — |
| PreCompact | not-exercised | config-error | — |
| PreModelRequest | — | config-error | — |
| PreToolUse | not-exercised | config-error | — |
| SessionEnd | not-exercised | config-error | — |
| SessionStart | confirmed (p95 35 ms) | config-error | — |
| Stop | not-exercised | config-error | — |
| StopFailure | not-exercised | — | — |
| UserPromptSubmit | confirmed (p95 36 ms) | config-error | — |
| afterAgentResponse | — | — | — |
| afterFileEdit | — | — | — |
| afterMCPExecution | — | — | — |
| afterShellExecution | — | — | — |
| afterTabFileEdit | — | — | — |
| beforeMCPExecution | — | — | — |
| beforeReadFile | — | — | — |
| beforeShellExecution | — | — | — |
| beforeSubmitPrompt | — | — | — |
| postToolUse | — | — | — |
| postToolUseFailure | — | — | — |
| preCompact | — | — | — |
| preToolUse | — | — | — |
| sessionEnd | — | — | — |
| sessionStart | — | — | — |
| stop | — | — | — |

## Scenario verdicts (inconclusive, invalid and denied-no-result-evidence are not passes)

| Scenario | App | Ran | Exit | Signal | Survivors | Checks | Corrupt lines |
|---|---|---|---|---|---|---|---|
| H13 | claude | true | 1 | — | 0 | hooksFired=2; context="inconclusive: model call failed" | 0 |
| H13 | codex | true | 0 | — | 0 | hooksFired=0; context="inconclusive: no hook fired" | 0 |

## Hook process cost — rows over the 50 ms p99 target

- node-recorder payload 1024 B × 1 concurrent: p50 52.075917 ms, p95 56.934791 ms, p99 59.833125 ms, max 68.501792 ms
- node-recorder payload 1024 B × 10 concurrent: p50 65.096209 ms, p95 69.2265 ms, p99 76.938166 ms, max 81.726833 ms
- node-recorder payload 1024 B × 50 concurrent: p50 164.245208 ms, p95 212.268291 ms, p99 225.027042 ms, max 234.128417 ms
- node-recorder payload 1048576 B × 1 concurrent: p50 53.30825 ms, p95 58.587292 ms, p99 67.05625 ms, max 166.727458 ms
- node-recorder payload 1048576 B × 10 concurrent: p50 66.210375 ms, p95 69.16125 ms, p99 70.887333 ms, max 75.179792 ms
- node-recorder payload 1048576 B × 50 concurrent: p50 187.324 ms, p95 237.354375 ms, p99 259.476833 ms, max 270.579542 ms

Transcript latency resolution: 100 ms (runner poll interval).
