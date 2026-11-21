// packages/daemon/src/peercred.ts — who is on the other end of an RPC connection (m3-interfaces v6/v7, M10 security
// re-review finding 2; v7: review G2/G3). On accept, the daemon reads from the unix socket, via macOS getsockopt:
//   SOL_LOCAL/LOCAL_PEERTOKEN  → audit_token_t (8 × u32), snapshotted by the kernel AT CONNECT: euid val[1],
//                                egid val[2], pid val[5], pidversion val[7]
//   SOL_LOCAL/LOCAL_PEERCRED   → struct xucred: uid and groups (cross-checked against the token's euid)
//   SOL_LOCAL/LOCAL_PEERPID    → pid (cross-checked against the token's pid)
// `identity` = "<pid>@v<pidversion>" comes entirely from the connect-time audit token, so a process that later reuses
// the pid has a different pidversion and can never be mistaken for the original caller (no proc_pidinfo lookup, no
// accept-time race). Every returned length is checked: a truncated struct (a future kernel change) gives null.
// Node has no API for these calls, so they go through Node's built-in `node:ffi` (no new dependency). It is still
// experimental and needs `--experimental-ffi` (DAEMON_NODE_FLAGS); without it `loadPeerReader()` returns null. The
// daemon then refuses to start, and a startup self-test (daemon.ts) also refuses to start if the reader does not
// identify the daemon's own test connection correctly. The kernel fills these values; nothing in a request can.
import { createRequire } from 'node:module';

export interface PeerCred {
  uid: number; gid: number; groups: number[];
  pid: number; pidversion: number;
  auditToken: number[];        // the raw 8 × u32 audit token (for M10: code-signing checks by audit token)
  identity: string;            // "<pid>@v<pidversion>"
}
/** Returns null when the credentials cannot be read or do not agree (non-unix socket, peer gone, truncated struct). */
export type PeerReader = (fd: number) => PeerCred | null;

/** Node flags the daemon must run with (plist, tests). The warning flag keeps launchd.err.log at one line per start. */
export const DAEMON_NODE_FLAGS: readonly string[] = Object.freeze(['--experimental-ffi', '--disable-warning=ExperimentalWarning']);

const SOL_LOCAL = 0;
const LOCAL_PEERCRED = 1;
const LOCAL_PEERPID = 2;
const LOCAL_PEERTOKEN = 6;
const XUCRED_SIZE = 76;        // struct xucred: u_int cr_version; uid_t cr_uid; short cr_ngroups; gid_t cr_groups[16]
const TOKEN_SIZE = 32;         // audit_token_t: unsigned int val[8]

type FfiFn = (...args: unknown[]) => number;
interface FfiModule { dlopen(path: string, defs: Record<string, { arguments: string[]; return: string }>): { functions: Record<string, FfiFn> } }

/** getsockopt into a fresh buffer of exactly `size` bytes; null unless rc == 0 AND the kernel filled exactly `size`. */
export function readSockopt(getsockopt: (...args: unknown[]) => number, fd: number, option: number, size: number): Buffer | null {
  const buf = Buffer.alloc(size);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(size);
  if (getsockopt(fd, SOL_LOCAL, option, buf, len) !== 0) return null;
  return len.readUInt32LE(0) === size ? buf : null;
}

export function loadPeerReader(): PeerReader | null {
  if (process.platform !== 'darwin') return null;
  let ffi: FfiModule | undefined;
  try { ffi = process.getBuiltinModule('node:ffi') as FfiModule | undefined; } catch { ffi = undefined; }
  if (!ffi) {
    try { ffi = createRequire(import.meta.url)('node:ffi') as FfiModule; } catch { return null; }
  }
  let getsockopt: FfiFn;
  try {
    getsockopt = ffi.dlopen('/usr/lib/libSystem.B.dylib', {
      getsockopt: { arguments: ['int32', 'int32', 'int32', 'buffer', 'buffer'], return: 'int32' },
    }).functions.getsockopt;
  } catch {
    return null;
  }
  if (typeof getsockopt !== 'function') return null;
  return makePeerReader(getsockopt);
}

/** The reader over a given getsockopt (the real one from libSystem, or a fake in tests). */
export function makePeerReader(getsockopt: (...args: unknown[]) => number): PeerReader {
  return (fd: number): PeerCred | null => {
    if (!Number.isInteger(fd) || fd < 0) return null;
    const token = readSockopt(getsockopt, fd, LOCAL_PEERTOKEN, TOKEN_SIZE);
    const cred = readSockopt(getsockopt, fd, LOCAL_PEERCRED, XUCRED_SIZE);
    const pidBuf = readSockopt(getsockopt, fd, LOCAL_PEERPID, 4);
    if (!token || !cred || !pidBuf) return null;
    const val = Array.from({ length: 8 }, (_, i) => token.readUInt32LE(4 * i));
    if (cred.readUInt32LE(0) !== 0) return null;                    // XUCRED_VERSION
    const uid = cred.readUInt32LE(4);
    const ngroups = Math.max(0, Math.min(16, cred.readInt16LE(8)));
    const groups = Array.from({ length: ngroups }, (_, i) => cred.readUInt32LE(12 + 4 * i));
    const pid = val[5];
    if (pid <= 0 || pidBuf.readInt32LE(0) !== pid || val[1] !== uid) return null;   // all three views must agree
    return { uid, gid: groups[0] ?? val[2], groups, pid, pidversion: val[7], auditToken: val, identity: `${pid}@v${val[7]}` };
  };
}
