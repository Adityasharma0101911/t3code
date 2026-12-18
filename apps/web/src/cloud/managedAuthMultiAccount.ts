import {
  createManagedRelaySession,
  createMultiCloudAccountService,
  managedRelayAccountSessionsAtom,
  managedRelaySessionAtom,
  type MultiCloudAccountSource,
  putManagedRelayAccountSession,
  removeManagedRelayAccountSession,
} from "@t3tools/client-runtime/relay";
import type { AtomRegistry } from "effect/reactivity";

const MULTI_ACCOUNT_STORAGE_KEY = "t3code.experimental.multiAccount";

function readMultiAccountFlag(): boolean {
  try {
    return globalThis.localStorage?.getItem(MULTI_ACCOUNT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

// shortcut: a localStorage flag read once at load, off by default; a settings toggle once this
// leaves the experiment. Needs a Clerk instance with multi-session turned on.
export const multiAccountEnabled = readMultiAccountFlag();

/** The part of a multi-session Clerk instance this service reads. */
export interface MultiAccountClerk extends MultiCloudAccountSource {
  readonly client?:
    | {
        readonly signedInSessions: ReadonlyArray<{
          readonly user: { readonly id: string } | null;
          getToken(options: { readonly template: string }): Promise<string | null>;
        }>;
      }
    | null
    | undefined;
}

export interface MultiAccountRelayDependencies {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly relayTokenOptions: () => { readonly template: string };
  readonly removeRelayRoutes: () => void;
  readonly resetRelayTokenCache: () => Promise<void>;
  readonly cleanUpAllAccounts: () => Promise<void>;
}

/**
 * Every signed-in account keeps its relay session; the current one drives discovery and
 * connections. Relay routes in the registry belong to the selected account, so they are removed
 * when the selection moves and discovery adds the next account's.
 */
export function createMultiAccountManagedRelayService(deps: MultiAccountRelayDependencies) {
  const { registry } = deps;
  let selectedAccountId: string | null = null;

  /** Reads the given account's own session token, whichever session Clerk has active. */
  const accountTokenReader = (clerk: MultiAccountClerk, accountId: string) => async () => {
    // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk's client, not an environment RPC client
    const session = clerk.client?.signedInSessions.find((entry) => entry.user?.id === accountId);
    return session ? await session.getToken(deps.relayTokenOptions()) : null;
  };

  const dropAllAccounts = () => {
    removeManagedRelayAccountSession(registry, null);
    registry.set(managedRelaySessionAtom, null);
  };

  return createMultiCloudAccountService<MultiAccountClerk>({
    deactivate: (accountId) => {
      if (accountId === null) return dropAllAccounts();
      removeManagedRelayAccountSession(registry, accountId);
      if (registry.get(managedRelaySessionAtom)?.accountId === accountId) {
        registry.set(managedRelaySessionAtom, null);
      }
    },
    detach: () => {
      selectedAccountId = null;
      dropAllAccounts();
    },
    // The signed-out account's routes left with the selection; only its cached relay tokens remain.
    cleanUp: ({ accountId }) =>
      accountId === null ? deps.cleanUpAllAccounts() : deps.resetRelayTokenCache(),
    activate: ({ source, accountId }) =>
      putManagedRelayAccountSession(
        registry,
        createManagedRelaySession({
          accountId,
          readClerkToken: accountTokenReader(source, accountId),
        }),
      ),
    select: (accountId) => {
      if (selectedAccountId !== null && selectedAccountId !== accountId) deps.removeRelayRoutes();
      selectedAccountId = accountId;
      registry.set(
        managedRelaySessionAtom,
        accountId === null
          ? null
          : (registry.get(managedRelayAccountSessionsAtom).get(accountId) ?? null),
      );
    },
  });
}
