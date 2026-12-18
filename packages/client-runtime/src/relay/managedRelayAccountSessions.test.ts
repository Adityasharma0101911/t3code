import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, vi } from "vite-plus/test";

import * as ManagedRelay from "./managedRelay.ts";
import {
  putManagedRelayAccountSession,
  removeManagedRelayAccountSession,
} from "./managedRelayAccountSessions.ts";
import {
  createManagedRelayQueryManager,
  createManagedRelaySession,
  deregisterManagedRelayEnvironment,
  ManagedRelaySessionError,
  setManagedRelaySession,
} from "./managedRelayState.ts";

let registry = AtomRegistry.make();
afterEach(() => {
  registry.dispose();
  registry = AtomRegistry.make();
});

const environmentId = EnvironmentId.make("environment-1");

function createClient(overrides: Partial<ManagedRelay.ManagedRelayClient["Service"]>) {
  const unused = () => Effect.die("unused");
  return ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    listEnvironments: unused,
    listDevices: unused,
    createEnvironmentLinkChallenge: unused,
    linkEnvironment: unused,
    unlinkEnvironment: unused,
    getT3ChatLink: unused,
    createT3ChatLinkRequest: unused,
    unlinkT3Chat: unused,
    listHostRequests: unused,
    approveHostRequest: unused,
    rejectHostRequest: unused,
    getEnvironmentStatus: unused,
    connectEnvironment: unused,
    registerDevice: unused,
    unregisterDevice: unused,
    registerLiveActivity: unused,
    getAgentActivitySnapshot: unused,
    resetTokenCache: Effect.void,
    ...overrides,
  });
}

/** Signs in `current` as the current account and `others` as background accounts. */
function signIn(current: string, others: ReadonlyArray<string>) {
  setManagedRelaySession(registry, {
    accountId: current,
    readClerkToken: () => Promise.resolve(`token-for-${current}`),
  });
  for (const accountId of others) {
    putManagedRelayAccountSession(
      registry,
      createManagedRelaySession({
        accountId,
        readClerkToken: () => Promise.resolve(`token-for-${accountId}`),
      }),
    );
  }
}

const deregister = (
  accountId: string,
  unlinkEnvironment: ManagedRelay.ManagedRelayClient["Service"]["unlinkEnvironment"],
) =>
  deregisterManagedRelayEnvironment(registry, { accountId, environmentId }).pipe(
    Effect.provideService(ManagedRelay.ManagedRelayClient, createClient({ unlinkEnvironment })),
  );

describe("managed relay account sessions", () => {
  it.effect("sends a background account's own token, never the current account's", () =>
    Effect.gen(function* () {
      const unlinkEnvironment = vi.fn(() => Effect.succeed({ ok: true }));
      signIn("work", ["personal"]);

      yield* deregister("personal", unlinkEnvironment);
      yield* deregister("work", unlinkEnvironment);

      expect(unlinkEnvironment.mock.calls).toEqual([
        [{ clerkToken: "token-for-personal", environmentId }],
        [{ clerkToken: "token-for-work", environmentId }],
      ]);
    }),
  );

  it.effect("refuses an account that is neither current nor signed in in the background", () =>
    Effect.gen(function* () {
      const unlinkEnvironment = vi.fn(() => Effect.succeed({ ok: true }));
      signIn("work", ["personal"]);
      removeManagedRelayAccountSession(registry, "personal");

      const signedOut = yield* deregister("personal", unlinkEnvironment).pipe(Effect.flip);
      const unknown = yield* deregister("stranger", unlinkEnvironment).pipe(Effect.flip);

      expect(signedOut).toBeInstanceOf(ManagedRelaySessionError);
      expect(unknown).toBeInstanceOf(ManagedRelaySessionError);
      expect(unlinkEnvironment).not.toHaveBeenCalled();
    }),
  );

  it.effect("lists each account's environments with that account's token", () =>
    Effect.gen(function* () {
      const listEnvironments = vi.fn(({ clerkToken }: { readonly clerkToken: string }) =>
        Effect.succeed([
          {
            environmentId: EnvironmentId.make(`environment-of-${clerkToken}`),
            label: clerkToken,
            endpoint: {
              httpBaseUrl: "https://environment.example.test",
              wsBaseUrl: "wss://environment.example.test",
              providerKind: "cloudflare_tunnel" as const,
            },
            linkedAt: "2026-06-01T00:00:00.000Z",
          },
        ]),
      );
      const manager = createManagedRelayQueryManager(
        Atom.runtime(
          Layer.succeed(ManagedRelay.ManagedRelayClient, createClient({ listEnvironments })),
        ),
      );
      signIn("work", ["personal"]);

      const personal = yield* AtomRegistry.getResult(
        registry,
        manager.environmentsAtom("personal"),
      );
      const work = yield* AtomRegistry.getResult(registry, manager.environmentsAtom("work"));

      expect(personal.map((environment) => environment.label)).toEqual(["token-for-personal"]);
      expect(work.map((environment) => environment.label)).toEqual(["token-for-work"]);
    }),
  );

  it.effect("clears every background session at once", () =>
    Effect.gen(function* () {
      signIn("work", ["personal", "side"]);
      removeManagedRelayAccountSession(registry, null);

      const error = yield* deregister("side", () => Effect.succeed({ ok: true })).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ManagedRelaySessionError);
    }),
  );
});
