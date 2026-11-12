# Vendored from ClaudeGPT Companion

Source: ~/Developer/claudegpt-companion, companiond/, commit 4acadfbc9810596dfe0244f74978cfd3baef0fac, copied 2026-11-11.
Copied byte-for-byte; never edited here. The Companion repository was not modified (`git status --porcelain` empty
before and after). Companion's own tests for these modules (every test file that exists for them, including test/claude/readFs.test.ts) are
copied alongside and run in this repo's check; modules with no Companion test of their own have none here.

Excluded and why: none

Redactor tests: Companion's test/jail/redactor.test.ts is vendored as test/jail/redactor.companion-test.ts (same bytes,
renamed so scripts/check.sh does not auto-discover it). It runs only through packages/core/test/vendor-redactor.test.ts,
which skips exactly one test, "the jail's injection point is the redactor, and every jail context uses it". That test
scans every file in src/jail/ for a `redact: redactToolOutput` assignment, which lives in jail/main.ts (jail code, out
of scope, not vendored), so it fails here. The wrapper asserts exit 0 and 0 failures with the skip, that the skip removes exactly one test (this Node drops
skip-pattern matches from the TAP totals instead of reporting them as skipped), and that without the skip that title is
the only failure.

| File | sha256 |
|---|---|
| src/lineBuffer.ts | 8c53e4e6c0230d0d4c8c0d8a774ea86718f128a775b528393896b575ce47f2b4 |
| src/claude/readFs.ts | 30846b858f4422c814abbd06c8094cb999a5af13ea1472b26e621c36a07c8f3b |
| src/claude/paths.ts | 1ba355512e4b9e5997f3f0ac15ca76d82758f57a8298ad9cd1f37b7d60ccd68d |
| src/transcript/parser.ts | 6d3b36d7b1f1a3c8d3454a38f231d0a6b5d7a17fbbc898572f7a65a090abb24d |
| src/transcript/terminal.ts | 2548f2540ccacabba0c925501c49f398795886be5ceb2f3ea62a8d7c9e3bf158 |
| src/transcript/tail.ts | 12f884e59af76594f50e8413389d502a87ab43eeb1b9f845be2511c388cfa9c4 |
| src/transcript/reader.ts | d1fb3dee2cc85f13bb5cc23f0b1abe4dd4d5ad6b6fc497018ec08ccd059c8f96 |
| src/transcript/subagents.ts | 2a528034a98424e8771c70b344cbba501f1812c10f412c773123dd65dcaacc96 |
| src/jail/redactor.ts | 3acd602be08b1f6b5508c9b46ccd095c1c3bdb9dcaa16117daef134f5a364d60 |
| src/jail/redact.ts | ef680c65a0d87fe3019b58dff9b0c676184bf72ff8ab917f0ed9ac4b164527ad |
| test/jail/redactor.companion-test.ts | c8b0804b566e2676c4e6b07be3a591a62fdd934cbf26183d2c798abad420b3f2 |
| src/jail/denyList.ts | 1926054f619419349e56b7ffcd59e718702c46bf65a50e8edf4d07ce942b5ee2 |
| src/jail/fold.ts | ac88fcd83e270602876ccdf6c3f9044ebc4585346a14e543776f84186e0a7755 |
| src/git/safeGit.ts | 228c215b8c283f678cbd5793552f124c690155be4c1de1a4451652b7d5473312 |
| src/git/configGate.ts | 31cc408151bb8035abc0dd025ee967c05f596e82c563c7f220a567b39bde60d3 |
| src/worktree/resolver.ts | 583cf4a56aa95aaf1da441d5b8e40af88f42e4497eff137382b8a18ef75d722a |
| test/claude/readFs.test.ts | 6660df10689d0bcc67c2593723aba3b42785d03b19481259d7eff87a5f0f2344 |
| test/lineBuffer.test.ts | 38a9eac9e01ddae48116947e89ffa45f442139f37876ae9cfa665f3a75ee3788 |
| test/transcript/parser.test.ts | e523e6c38b1bb596e7be52d4c5cfc3ea6f07cee6917bc76fc4e47af3079fc241 |
| test/transcript/reader.test.ts | c96d611b7d652269cb4a65c7036d0780bc70afb5ac688847a2469268631ab6a9 |
| test/transcript/tail.test.ts | 51bc74329d6eba5f5a0c74e6bfcee215665c1f87ff8d9639b6857ff619ffbf30 |
| test/transcript/terminal.test.ts | 681f43741490ca198190e784b2d1f0aa692ab7831646fdbc392af25aa351ea54 |
| test/jail/denyList.test.ts | 4480aa004e9d21e7e697c903eeafb5ba293f76aa0607aa2006b71751ab223c10 |
| test/git/configGate.test.ts | bbb984cee874ce354031ce25d57715edeed60954f2852214ea96e46cc8046386 |
| test/git/safeGit.test.ts | 035c5721f9fb6c49e46f5ca4a8c179bc79d13278e6545f7baca4da2f79e42595 |
| test/git/safeGitLocate.test.ts | f5e69686c708bd20c28783069dc6aa5689dac71f3a86fe0a3ff2974eebde4de5 |
| test/git/safeGitQueries.test.ts | 0f4fce3aba2592d7b80900c20764b725df7259dc60be712f352059a5e526cc49 |
| test/worktree/resolver.test.ts | 4eb2c95c6aba1d15e1504e1518c0bfbcece89cbc619a61406fbcd4c1af72dadf |
| test/helpers/fixtures.ts | f9a9511e0ae6210d56114ba589ed336a21e5e3ac5af13b3b3771725d74296c44 |
