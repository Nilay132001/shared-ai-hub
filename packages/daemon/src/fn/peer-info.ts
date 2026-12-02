// packages/daemon/src/fn/peer-info.ts — the pluggable PeerInfo reader (m10-functions v6 §1, D5). m3 v7 gives kernel
// credentials (uid, pid, pidversion, audit token) but no exe, argv, env names or ancestry. Reading those needs the GATED
// `aihub-peercred` helper (Task 13). Until Nilay approves it the default reader returns null for every connection:
// every caller is `unknown-agent` (reads only, what every app may see, no project, no writes) — fail safe.
import type { PeerCred } from '../peercred.ts';
import type { PeerInfo } from './identity.ts';

export type PeerInfoReader = (cred: Readonly<PeerCred>) => PeerInfo | null;
export const NO_PEER_INFO: PeerInfoReader = () => null;
/** Any real reader is wrapped: a foreign uid → null; a throwing reader → null. The reader itself must confirm the
 *  process at `pid` still has `pidversion` (pid reuse) before it reports anything. */
export function sameUserOnly(r: PeerInfoReader, uid = process.getuid!()): PeerInfoReader {
  return (c) => { if (c.uid !== uid) return null; try { return r(c); } catch { return null; } };
}
