// packages/core/src/security/app-attestation.ts — the proof that the CLI's parent is the signed AIHub.app (M10 §5b), as an
// opaque object instead of a caller-supplied boolean (review R3-I2). Only M10's peer-credential verifier may mint one,
// after `aihub-peercred` verified the parent pid's code signature (Team ID + bundle id) and the fd-3 nonce; a structural
// test pins the importers of `mintAppAttestation` (none in M5). `isAppAttestation` is what approval.ts checks.
declare const appAttestationBrand: unique symbol;
export type AppAttestation = { readonly parentPid: number; readonly teamId: string; readonly bundleId: string }
  & { readonly [appAttestationBrand]: true };

const minted = new WeakSet<object>();

/** M10 verifier only (structural test). Single-use: `isAppAttestation` accepts it once. */
export function mintAppAttestation(v: { parentPid: number; teamId: string; bundleId: string }): AppAttestation {
  const a = Object.freeze({ parentPid: v.parentPid, teamId: v.teamId, bundleId: v.bundleId });
  minted.add(a);
  return a as unknown as AppAttestation;
}

/** True for an attestation minted by the verifier and not yet used; using it spends it. */
export function takeAppAttestation(x: unknown): x is AppAttestation {
  if (typeof x !== 'object' || x === null || !minted.has(x)) return false;
  minted.delete(x);
  return true;
}
