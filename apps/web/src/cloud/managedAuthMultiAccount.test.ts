import { describe, expect, it } from "@effect/vitest";
import {
  managedRelayAccountSessionsAtom,
  managedRelaySessionAtom,
} from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import {
  createMultiAccountManagedRelayService,
  type MultiAccountClerk,
} from "./managedAuthMultiAccount";

type Listener = Parameters<MultiAccountClerk["addListener"]>[0];

/** A multi-session Clerk: every signed-in account, and the one that is active. */
function makeClerk() {
  let listener: Listener | null = null;
  const clerk: { -readonly [K in keyof MultiAccountClerk]: MultiAccountClerk[K] } = {
    client: undefined,
    addListener: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  };
  const show = (signedIn: ReadonlyArray<string>, active: string | null) => {
    const client = {
      id: "client_1",
      signedInSessions: signedIn.map((id) => ({
        user: { id },
        getToken: async ({ template }: { readonly template: string }) => `${template}:${id}`,
      })),
    };
    clerk.client = client;
    listener?.({ client, user: active === null ? null : { id: active } });
  };
  return { clerk, show };
}

function makeWorld() {
  const registry = AtomRegistry.make();
  const deps = {
    registry,
    relayTokenOptions: () => ({ template: "t3-relay" }),
    removeRelayRoutes: vi.fn(),
    resetRelayTokenCache: vi.fn(async () => undefined),
    cleanUpAllAccounts: vi.fn(async () => undefined),
  };
  const { clerk, show } = makeClerk();
  const detach = createMultiAccountManagedRelayService(deps).attach(clerk);
  const current = () => registry.get(managedRelaySessionAtom)?.accountId ?? null;
  const signedIn = () => [...registry.get(managedRelayAccountSessionsAtom).keys()];
  const waitFor = (assertion: () => void) => Effect.promise(() => vi.waitFor(assertion));
  /** Signs in A, then adds B and switches to it, the way Clerk's account switcher does. */
  const signInBoth = Effect.gen(function* () {
    show(["a"], "a");
    yield* waitFor(() => expect(current()).toBe("a"));
    show(["a", "b"], "b");
    yield* waitFor(() => expect(current()).toBe("b"));
    vi.clearAllMocks();
  });
  return { registry, deps, show, detach, current, signedIn, waitFor, signInBoth };
}

describe("multi-account managed relay authentication", () => {
  it.effect("keeps both accounts signed in, each reading its own Clerk session's token", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* world.signInBoth;

      const sessions = world.registry.get(managedRelayAccountSessionsAtom);
      expect(world.signedIn()).toEqual(["a", "b"]);
      expect(yield* sessions.get("a")!.readClerkToken()).toBe("t3-relay:a");
      expect(yield* sessions.get("b")!.readClerkToken()).toBe("t3-relay:b");
      world.detach();
    }),
  );

  it.effect("clears the previous account's relay routes when switching, and nothing else", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* world.signInBoth;

      world.show(["a", "b"], "a");

      expect(world.current()).toBe("a");
      expect(world.deps.removeRelayRoutes).toHaveBeenCalledTimes(1);
      expect(world.signedIn()).toEqual(["a", "b"]);
      expect(world.deps.cleanUpAllAccounts).not.toHaveBeenCalled();
      world.detach();
    }),
  );

  it.effect("leaves the current account and its routes alone when another account signs out", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* world.signInBoth;
      const current = world.registry.get(managedRelaySessionAtom);

      world.show(["b"], "b");
      yield* world.waitFor(() => expect(world.deps.resetRelayTokenCache).toHaveBeenCalledTimes(1));

      expect(world.registry.get(managedRelaySessionAtom)).toBe(current);
      expect(world.signedIn()).toEqual(["b"]);
      expect(world.deps.removeRelayRoutes).not.toHaveBeenCalled();
      expect(world.deps.cleanUpAllAccounts).not.toHaveBeenCalled();
      world.detach();
    }),
  );

  it.effect("moves to the remaining account when the current one signs out", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* world.signInBoth;

      world.show(["a"], "a");

      expect(world.current()).toBe("a");
      expect(world.signedIn()).toEqual(["a"]);
      expect(world.deps.removeRelayRoutes).toHaveBeenCalledTimes(1);
      world.detach();
    }),
  );

  it.effect("drops every account, its routes and its relay tokens when all sign out", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      yield* world.signInBoth;

      world.show([], null);
      yield* world.waitFor(() => expect(world.deps.resetRelayTokenCache).toHaveBeenCalledTimes(2));

      expect(world.current()).toBeNull();
      expect(world.signedIn()).toEqual([]);
      expect(world.deps.removeRelayRoutes).toHaveBeenCalledTimes(1);
      world.detach();
    }),
  );

  it.effect("cleans up everything when the app opens signed out", () =>
    Effect.gen(function* () {
      const world = makeWorld();

      world.show([], null);

      yield* world.waitFor(() => expect(world.deps.cleanUpAllAccounts).toHaveBeenCalledTimes(1));
      expect(world.current()).toBeNull();
      world.detach();
    }),
  );
});
