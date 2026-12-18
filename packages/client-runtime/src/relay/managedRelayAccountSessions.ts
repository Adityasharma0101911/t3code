import { Atom, type AtomRegistry } from "effect/reactivity";

import type { ManagedRelaySession } from "./managedRelayState.ts";

/**
 * Experimental multi-account mode: the relay session of every signed-in
 * account, so an account that is not the current one still reads its own Clerk
 * token. Stays empty unless an app opts in, which leaves single-account
 * behaviour unchanged; `managedRelaySessionAtom` remains the current account.
 */
export const managedRelayAccountSessionsAtom = Atom.make<ReadonlyMap<string, ManagedRelaySession>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:account-sessions"));

export function putManagedRelayAccountSession(
  registry: AtomRegistry.AtomRegistry,
  session: ManagedRelaySession,
): void {
  const sessions = new Map(registry.get(managedRelayAccountSessionsAtom));
  sessions.set(session.accountId, session);
  registry.set(managedRelayAccountSessionsAtom, sessions);
}

/** Drops one account's session, or every session when `accountId` is null. */
export function removeManagedRelayAccountSession(
  registry: AtomRegistry.AtomRegistry,
  accountId: string | null,
): void {
  const current = registry.get(managedRelayAccountSessionsAtom);
  if (accountId === null ? current.size === 0 : !current.has(accountId)) return;
  const sessions = new Map(current);
  if (accountId === null) sessions.clear();
  else sessions.delete(accountId);
  registry.set(managedRelayAccountSessionsAtom, sessions);
}
