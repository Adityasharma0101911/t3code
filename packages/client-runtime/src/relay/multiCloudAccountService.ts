import { reportAtomCommandResult, settlePromise } from "../state/runtime.ts";
import { isClientFromClerkApi } from "./cloudAccountService.ts";

/**
 * Experimental multi-session counterpart of `createCloudAccountService`: a switch only moves
 * `select`, and an account is cleaned up only when it signs out. With one account at a time
 * it calls its handlers exactly as `createCloudAccountService` does, apart from `select`.
 */
export interface MultiCloudAccountSource {
  readonly addListener: (
    listener: (resources: {
      readonly client?:
        | {
            readonly id?: string | null | undefined;
            /** Clerk's active and pending sessions; absent on a single-session source. */
            readonly signedInSessions?:
              | ReadonlyArray<{ readonly user?: { readonly id: string } | null | undefined }>
              | undefined;
          }
        | null
        | undefined;
      /** The account Clerk shows as current. */
      readonly user?: { readonly id: string } | null | undefined;
    }) => void,
  ) => () => void;
}

export interface MultiCloudAccountHandlers<S extends MultiCloudAccountSource> {
  /**
   * Synchronously drops one account's credentials so nothing reads it during
   * cleanup; null drops every credential (a signed-out launch).
   */
  readonly deactivate: (accountId: string | null) => void;
  /** Removes one account's data; null removes data left by any account. */
  readonly cleanUp: (input: {
    readonly source: S;
    readonly accountId: string | null;
    /** Whether `accountId` finished activating, so per-account registrations exist. */
    readonly wasActive: boolean;
  }) => Promise<void>;
  readonly prepare?: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isCurrent: () => boolean;
  }) => Promise<void>;
  /** Registers an account's credentials; it may not be the current account. */
  readonly activate: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isAccountTransition: boolean;
  }) => void;
  /** The current account, once it is active; null while none is. */
  readonly select: (accountId: string | null) => void;
  readonly onSignOutTransition?: (accountId: string) => void;
  /** Releases credentials when the service stops observing a Clerk instance. */
  readonly detach: () => void;
}

export type MultiCloudAccountStatus = "Activating" | "Active" | "Failed";

export type MultiCloudAccountState =
  | { readonly _tag: "Unobserved" }
  | {
      readonly _tag: "Observed";
      /** The account Clerk shows as current. */
      readonly current: string | null;
      /** What `select` last received. */
      readonly selected: string | null;
      readonly accounts: ReadonlyArray<{
        readonly accountId: string;
        readonly status: MultiCloudAccountStatus;
      }>;
    };

export interface MultiCloudAccountService<S extends MultiCloudAccountSource> {
  /** Observes `source` until the returned function runs; replaces any attached source. */
  readonly attach: (source: S) => () => void;
  readonly getState: () => MultiCloudAccountState;
}

interface ActivationPlan {
  readonly isAccountTransition: boolean;
  /** Accounts that left in the same Clerk change, cleaned up before this one prepares. */
  readonly cleanUps: ReadonlyArray<{ readonly accountId: string; readonly wasActive: boolean }>;
}

interface AccountEntry {
  readonly status: MultiCloudAccountStatus;
  /** Identity of the activation; replaced on every change so superseded work never applies. */
  readonly token: object;
  readonly plan: ActivationPlan;
}

type Resources = Parameters<Parameters<MultiCloudAccountSource["addListener"]>[0]>[0];

function signedInAccountIds(resources: Resources): ReadonlyArray<string> {
  const ids = new Set<string>();
  for (const session of resources.client?.signedInSessions ?? []) {
    if (session.user?.id) ids.add(session.user.id);
  }
  if (resources.user) ids.add(resources.user.id);
  return [...ids];
}

export function createMultiCloudAccountService<S extends MultiCloudAccountSource>(
  handlers: MultiCloudAccountHandlers<S>,
): MultiCloudAccountService<S> {
  let attached: { readonly source: S; readonly unsubscribe: () => void } | null = null;
  let observed = false;
  let current: string | null = null;
  let selected: string | null = null;
  const accounts = new Map<string, AccountEntry>();
  let tail: Promise<void> = Promise.resolve();

  const enqueue = (label: string, operation: () => Promise<void>) => {
    const run = tail.then(operation, operation);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    void settlePromise(() => run).then((result) => reportAtomCommandResult(result, { label }));
  };

  const syncSelection = () => {
    const next = current !== null && accounts.get(current)?.status === "Active" ? current : null;
    if (next === selected) return;
    selected = next;
    handlers.select(next);
  };

  const startActivation = (source: S, accountId: string, plan: ActivationPlan) => {
    const token = {};
    const isCurrent = () => accounts.get(accountId)?.token === token;
    accounts.set(accountId, { status: "Activating", token, plan });
    for (const cleanUp of plan.cleanUps) handlers.deactivate(cleanUp.accountId);
    enqueue("cloud account activation", async () => {
      try {
        for (const cleanUp of plan.cleanUps) {
          await handlers.cleanUp({ source, ...cleanUp });
        }
        if (!isCurrent()) return;
        await handlers.prepare?.({ source, accountId, isCurrent });
      } catch (error) {
        if (isCurrent()) accounts.set(accountId, { status: "Failed", token, plan });
        throw error;
      }
      if (!isCurrent()) return;
      accounts.set(accountId, { status: "Active", token, plan });
      handlers.activate({ source, accountId, isAccountTransition: plan.isAccountTransition });
      syncSelection();
    });
  };

  const observe = (source: S, resources: Resources) => {
    const signedIn = signedInAccountIds(resources);
    // An unreachable Clerk API at launch looks signed out; stay unobserved until
    // Clerk confirms it, so saved environments survive offline starts.
    if (signedIn.length === 0 && !observed && !isClientFromClerkApi(resources.client)) return;
    const isAccountTransition = observed;
    observed = true;
    current = resources.user?.id ?? null;

    const removed: Array<{ readonly accountId: string; readonly wasActive: boolean }> = [];
    for (const [accountId, entry] of accounts) {
      if (!signedIn.includes(accountId)) {
        removed.push({ accountId, wasActive: entry.status === "Active" });
      }
    }
    for (const { accountId } of removed) accounts.delete(accountId);
    const added = signedIn.filter((accountId) => !accounts.has(accountId));
    const retries = signedIn.filter((accountId) => accounts.get(accountId)?.status === "Failed");

    if (added.length > 0) {
      // A replaced account is cleaned up before the next one prepares, as a single-session switch does.
      added.forEach((accountId, index) =>
        startActivation(source, accountId, {
          isAccountTransition,
          cleanUps: index === 0 ? removed : [],
        }),
      );
    } else if (!isAccountTransition && signedIn.length === 0) {
      // A signed-out launch removes whatever an account left while the app was closed.
      handlers.deactivate(null);
      enqueue("cloud account cleanup", () =>
        handlers.cleanUp({ source, accountId: null, wasActive: false }),
      );
    } else {
      for (const cleanUp of removed) {
        handlers.onSignOutTransition?.(cleanUp.accountId);
        handlers.deactivate(cleanUp.accountId);
        enqueue("cloud account cleanup", () => handlers.cleanUp({ source, ...cleanUp }));
      }
    }
    // A rejected activation retries its original plan on the next emission,
    // minus any replaced account that has signed back in since.
    for (const accountId of retries) {
      const entry = accounts.get(accountId);
      if (!entry) continue;
      startActivation(source, accountId, {
        ...entry.plan,
        cleanUps: entry.plan.cleanUps.filter((cleanUp) => !accounts.has(cleanUp.accountId)),
      });
    }
    syncSelection();
  };

  const detach = () => {
    if (!attached) return;
    attached.unsubscribe();
    attached = null;
    observed = false;
    current = null;
    selected = null;
    accounts.clear();
    handlers.detach();
  };

  return {
    attach(source) {
      detach();
      const entry = {
        source,
        unsubscribe: source.addListener((resources) => {
          // Clerk reports `user: undefined` until it loads.
          if (resources.user === undefined) return;
          observe(source, resources);
        }),
      };
      attached = entry;
      return () => {
        if (attached === entry) detach();
      };
    },
    getState: () =>
      observed
        ? {
            _tag: "Observed",
            current,
            selected,
            accounts: [...accounts].map(([accountId, entry]) => ({
              accountId,
              status: entry.status,
            })),
          }
        : { _tag: "Unobserved" },
  };
}
