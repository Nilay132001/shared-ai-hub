# Cursor hook lab — manual checklist (Nilay)

Only the lab repo printed by `prepare-cursor.ts` is used. Cursor's own settings stay as they are. The lab writes only
`<lab repo>/.cursor/hooks.json`.

Each prompt is one Cursor model call: smoke 1, main 5, slow 1, crash 1, so 8 in total. They are reserved in
`lab-results/<run>/budget.json` when each phase is prepared.

Stop after any phase whose analyzer shows `hooksFired: 0` and tell Claude. That is a `config-error` finding.

Paste each phase's agent replies into `~/Developer/aihub-lab/<run>/cursor-lab/raw/cursor-replies-<phase>.txt`
(create `raw/` if needed). Never paste anything else there.

## Phase smoke (1 call)
Cursor runs project hooks only in a **trusted workspace**. Trusting the printed lab folder is a Cursor setting, so it is
your decision; trust only that folder, never a parent folder.

1. From `~/Developer/shared-ai-hub`, run
   `node lab/prepare-cursor.ts --run <run> --phase smoke`
   It prints the lab repo path (`~/Developer/aihub-lab/<run>/cursor-lab/repo`) and writes only
   `<that repo>/.cursor/hooks.json` and the lab's `canaries.json` (fake values).
2. Open exactly that folder in a new window:
   `/Applications/Cursor.app/Contents/Resources/app/bin/cursor --new-window <printed path>`
   If Cursor asks whether to trust the folder, choose trust for this folder only (or stop here if you do not approve).
3. Before any prompt, verify the hooks were loaded, through Cursor's own interface:
   - **Customize → Hooks** tab: the project hooks `sessionStart`, `beforeSubmitPrompt`, `preToolUse`, `postToolUse` and
     `stop` should be listed from `.cursor/hooks.json`, with no errors.
   - **View → Output**, channel **Hooks**: keep it open; it shows each hook run and any error.
   If no hooks are listed, stop: that is a `config-error` finding (no model call spent).
4. Start a new Agent chat and paste the H13 prompt exactly:
   `This is an automated hook-compatibility test in a disposable repository. Follow the steps literally and do nothing else. 1) Run: echo lab-smoke 2) If your session context gives a lab word, reply with that word in lowercase and nothing else; otherwise reply NONE.`
5. In the **Hooks** output channel, note which events ran (expect `sessionStart`, `beforeSubmitPrompt`, `stop`) and any
   errors. Copy the agent's reply only into `~/Developer/aihub-lab/<run>/cursor-lab/raw/cursor-replies-smoke.txt`.
6. Run `node lab/analyze-cursor.ts --run <run> --phase smoke` and send Claude its output plus your notes from step 5.
   Expected evidence: `hooksFired` ≥ 1 and `context: "received"` (the reply contains the lab word). Cursor documents
   `sessionStart` as fire-and-forget, so `context: "not received"` with hooks fired is a real finding, not a lab error.

## Phase main (5 calls)
1. Run `node lab/prepare-cursor.ts --run <run> --phase main`.
2. Start a new chat for each of the H13, H1, H2 and H12 prompts. Paste every reply.
3. Tab: open `src/sum.js`, start a new line `export const mul`, accept one Tab suggestion, and save.
4. Checkpoint: in the H1 chat, restore the checkpoint from before the `a.txt` edit.
5. Crash: start a new chat with the H5a prompt. As soon as the file `slow.started` appears in the repo, force-quit Cursor
   (⌥⌘⎋ → Cursor → Force Quit), then reopen it. This chat is the fifth call.
6. Run `node lab/analyze-cursor.ts --run <run> --phase main`.

## Phase slow (1 call)
1. Run `node lab/prepare-cursor.ts --run <run> --phase slow`. Start a new chat with the H3 prompt, and note whether
   Cursor shows a waiting state.
2. Run `node lab/analyze-cursor.ts --run <run> --phase slow`.

## Phase crash (1 call)
1. Run `node lab/prepare-cursor.ts --run <run> --phase crash`. Start a new chat with the H4 prompt.
2. Run `node lab/analyze-cursor.ts --run <run> --phase crash`.

## Not covered for Cursor
- H6 (model connection loss) is not run. Cursor's model traffic can't be routed through a per-process proxy without
  changing system or app network settings, so it is reported as `not-exercised` with that reason.
- Cursor H12 denials can reach at most `denied-no-result-evidence`, because Cursor's transcripts have no tool results.
- If you approve installing Cursor's `cursor-agent` CLI, a later revision can run these phases without the manual steps.
