import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { type CloudAccountState, createCloudAccountService } from "./cloudAccountService.ts";
import {
  type MultiCloudAccountState,
  createMultiCloudAccountService,
} from "./multiCloudAccountService.ts";

type Resources = {
  readonly client?:
    | {
        readonly id?: string | undefined;
        readonly signedInSessions?: ReadonlyArray<{ readonly user: { readonly id: string } }>;
      }
    | undefined;
  readonly user?: { readonly id: string } | null | undefined;
};
type Listener = (resources: Resources) => void;

function makeSource() {
  let listener: Listener | null = null;
  const source = {
    addListener: (next: Listener) => {
      listener = next;
      return () => {
        if (listener === next) listener = null;
      };
    },
  };
  return { source, emit: (resources: Resources) => listener?.(resources) };
}

/** What a multi-session Clerk emits: every signed-in account, and the current one. */
const clerk = (signedIn: ReadonlyArray<string>, current: string | null): Resources => ({
  client: { id: "client_1", signedInSessions: signedIn.map((id) => ({ user: { id } })) },
  user: current === null ? null : { id: current },
});

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary that drains every promise chain the services start; random sequences have no single milestone to await
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeMultiService(options: { readonly failPrepareOnce?: ReadonlySet<string> } = {}) {
  const log: string[] = [];
  const failed = new Set<string>();
  const service = createMultiCloudAccountService<ReturnType<typeof makeSource>["source"]>({
    deactivate: (accountId) => log.push(`deactivate:${accountId}`),
    detach: () => log.push("detach"),
    onSignOutTransition: (accountId) => log.push(`signOutTransition:${accountId}`),
    cleanUp: async ({ accountId, wasActive }) => {
      log.push(`cleanUp:${accountId}:${wasActive}`);
    },
    prepare: async ({ accountId }) => {
      log.push(`prepare:${accountId}`);
      if (options.failPrepareOnce?.has(accountId) && !failed.has(accountId)) {
        failed.add(accountId);
        throw new Error(`prepare ${accountId} failed`);
      }
    },
    activate: ({ accountId, isAccountTransition }) =>
      log.push(`activate:${accountId}:${isAccountTransition}`),
    select: (accountId) => log.push(`select:${accountId}`),
  });
  return { service, log };
}

function muteFailureReports() {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
}

describe("createMultiCloudAccountService", () => {
  muteFailureReports();

  it("keeps every account active and only moves the selection on a switch", async () => {
    const { service, log } = makeMultiService();
    const { source, emit } = makeSource();
    service.attach(source);
    emit(clerk(["a"], "a"));
    await settle();
    emit(clerk(["a", "b"], "b"));
    await settle();
    expect(log).toEqual([
      "prepare:a",
      "activate:a:false",
      "select:a",
      // Nothing of a's shows while Clerk already reports b.
      "select:null",
      "prepare:b",
      "activate:b:true",
      "select:b",
    ]);
    log.length = 0;
    emit(clerk(["a", "b"], "a"));
    await settle();
    expect(log).toEqual(["select:a"]);
    expect(service.getState()).toEqual({
      _tag: "Observed",
      current: "a",
      selected: "a",
      accounts: [
        { accountId: "a", status: "Active" },
        { accountId: "b", status: "Active" },
      ],
    });
  });

  it("cleans up only the account that signed out", async () => {
    const { service, log } = makeMultiService();
    const { source, emit } = makeSource();
    service.attach(source);
    emit(clerk(["a", "b"], "b"));
    await settle();
    log.length = 0;
    emit(clerk(["a"], "a"));
    await settle();
    expect(log).toEqual(["signOutTransition:b", "deactivate:b", "select:a", "cleanUp:b:true"]);
    expect(service.getState()).toMatchObject({
      selected: "a",
      accounts: [{ accountId: "a", status: "Active" }],
    });
  });

  it("selects nothing while Clerk shows no current account, without touching the others", async () => {
    const { service, log } = makeMultiService();
    const { source, emit } = makeSource();
    service.attach(source);
    emit(clerk(["a", "b"], "a"));
    await settle();
    log.length = 0;
    emit(clerk(["b"], null));
    await settle();
    expect(log).toEqual(["signOutTransition:a", "deactivate:a", "select:null", "cleanUp:a:true"]);
    log.length = 0;
    emit(clerk(["b"], "b"));
    expect(log).toEqual(["select:b"]);
  });

  it("never wipes an account that signed back in when a retry replays an old switch", async () => {
    const { service, log } = makeMultiService({ failPrepareOnce: new Set(["b"]) });
    const { source, emit } = makeSource();
    service.attach(source);
    emit(clerk(["a"], "a"));
    await settle();
    // A single-session style switch: a is replaced by b, whose preparation fails.
    emit(clerk(["b"], "b"));
    await settle();
    expect(service.getState()).toMatchObject({ accounts: [{ accountId: "b", status: "Failed" }] });
    log.length = 0;
    // a signs back in; the same emission retries b.
    emit(clerk(["a", "b"], "a"));
    await settle();
    expect(log.filter((entry) => /^(deactivate|cleanUp):a/u.test(entry))).toEqual([]);
    expect(service.getState()).toMatchObject({
      selected: "a",
      accounts: [
        { accountId: "b", status: "Active" },
        { accountId: "a", status: "Active" },
      ],
    });
  });

  it("ignores an offline launch that looks signed out", async () => {
    const { service, log } = makeMultiService();
    const { source, emit } = makeSource();
    service.attach(source);
    emit({ client: { id: "client_init", signedInSessions: [] }, user: null });
    emit({ client: { id: "" }, user: null });
    await settle();
    expect(service.getState()).toEqual({ _tag: "Unobserved" });
    expect(log).toEqual([]);
  });
});

// Every random sequence is seeded, so a failure reproduces exactly.

const RUNS = 10_000;
const PLACEHOLDER_CLIENT_IDS = ["", "client_init", "client_DUMMY_ID"] as const;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const pick = <A>(random: () => number, items: ReadonlyArray<A>): A =>
  items[Math.floor(random() * items.length)]!;

/**
 * How each async handler call ends, in call order: at once, parked until the
 * sequence releases it, or rejected. Both services draw from the same script,
 * so they diverge only if they call their handlers differently.
 */
function makeOutcomes(seed: number) {
  const random = mulberry32(seed ^ 0x9e37_79b9);
  const outcomes = {
    allSucceed: false,
    next: (): "ok" | "gate" | "fail" => {
      const roll = random();
      if (outcomes.allSucceed || roll < 0.6) return "ok";
      return roll < 0.85 ? "gate" : "fail";
    },
  };
  return outcomes;
}

function makeHandlerSteps(seed: number) {
  const outcomes = makeOutcomes(seed);
  const gates: Array<() => void> = [];
  const step = async (label: string) => {
    const outcome = outcomes.next();
    if (outcome === "gate") await new Promise<void>((resolve) => gates.push(resolve));
    if (outcome === "fail") throw new Error(`${label} rejected`);
  };
  const releaseAll = async () => {
    await settle();
    while (gates.length > 0) {
      gates.shift()!();
      await settle();
    }
  };
  return { outcomes, gates, step, releaseAll };
}

/** Greedily drops single operations while the sequence still fails. */
async function shrink<Op>(
  ops: ReadonlyArray<Op>,
  fails: (ops: ReadonlyArray<Op>) => Promise<boolean>,
): Promise<ReadonlyArray<Op>> {
  let current = ops;
  for (let progress = true; progress;) {
    progress = false;
    for (let index = 0; index < current.length; index += 1) {
      const candidate = [...current.slice(0, index), ...current.slice(index + 1)];
      if (await fails(candidate)) {
        current = candidate;
        progress = true;
        break;
      }
    }
  }
  return current;
}

type SingleSessionOp =
  | {
      readonly kind: "emit";
      readonly user: string | null | undefined;
      readonly clientId: string;
      readonly withSessions: boolean;
    }
  | { readonly kind: "drain" }
  | { readonly kind: "release" }
  | { readonly kind: "reattach" };

function singleSessionOps(random: () => number): SingleSessionOp[] {
  const ops: SingleSessionOp[] = [];
  const length = 1 + Math.floor(random() * 30);
  for (let index = 0; index < length; index += 1) {
    const roll = random();
    if (roll < 0.55) {
      const userRoll = random();
      const user =
        userRoll < 0.05 ? undefined : userRoll < 0.3 ? null : pick(random, ["a", "b", "c"]);
      const clientId = random() < 0.8 ? "client_1" : pick(random, PLACEHOLDER_CLIENT_IDS);
      ops.push({ kind: "emit", user, clientId, withSessions: random() < 0.5 });
    } else if (roll < 0.8) {
      ops.push({ kind: "drain" });
    } else if (roll < 0.95) {
      ops.push({ kind: "release" });
    } else {
      ops.push({ kind: "reattach" });
    }
  }
  return ops;
}

function projectSingle(state: CloudAccountState): string {
  return state._tag === "Unobserved" || state._tag === "SignedOut"
    ? state._tag
    : `${state._tag}:${state.accountId}`;
}

function projectMulti(state: MultiCloudAccountState): string {
  if (state._tag === "Unobserved") return "Unobserved";
  const [only, ...rest] = state.accounts;
  if (!only) return "SignedOut";
  return rest.length === 0 ? `${only.status}:${only.accountId}` : JSON.stringify(state.accounts);
}

/** Runs one service through `ops` and returns every handler call and state, in order. */
async function traceSingleSession(
  kind: "single" | "multi",
  ops: ReadonlyArray<SingleSessionOp>,
  outcomeSeed: number,
): Promise<ReadonlyArray<string>> {
  const log: string[] = [];
  const { gates, step, releaseAll } = makeHandlerSteps(outcomeSeed);
  const { source, emit } = makeSource();
  const record = (entry: string) => {
    log.push(entry);
    return step(entry);
  };
  const shared = {
    detach: () => void log.push("detach"),
    onSignOutTransition: () => void log.push("signOutTransition"),
    cleanUp: ({ accountId, wasActive }: { accountId: string | null; wasActive: boolean }) =>
      record(`cleanUp:${accountId}:${wasActive}`),
    prepare: ({ accountId }: { accountId: string }) => record(`prepare:${accountId}`),
    activate: ({
      accountId,
      isAccountTransition,
    }: {
      accountId: string;
      isAccountTransition: boolean;
    }) => void log.push(`activate:${accountId}:${isAccountTransition}`),
  };
  const service =
    kind === "single"
      ? (() => {
          const single = createCloudAccountService<typeof source>({
            ...shared,
            deactivate: () => void log.push("deactivate"),
          });
          return { attach: single.attach, state: () => projectSingle(single.getState()) };
        })()
      : (() => {
          const multi = createMultiCloudAccountService<typeof source>({
            ...shared,
            // The single-account vocabulary has no account argument and no selection.
            deactivate: () => void log.push("deactivate"),
            select: () => undefined,
          });
          return { attach: multi.attach, state: () => projectMulti(multi.getState()) };
        })();

  let detach = service.attach(source);
  for (const op of ops) {
    switch (op.kind) {
      case "emit": {
        const user = op.user === undefined ? undefined : op.user === null ? null : { id: op.user };
        emit({
          user,
          client: {
            id: op.clientId,
            ...(op.withSessions ? { signedInSessions: user ? [{ user }] : [] } : {}),
          },
        });
        break;
      }
      case "drain":
        await settle();
        break;
      case "release":
        gates.shift()?.();
        break;
      case "reattach":
        detach();
        detach = service.attach(source);
        break;
    }
    log.push(`state:${service.state()}`);
  }
  await releaseAll();
  log.push(`final:${service.state()}`);
  return log;
}

describe("createMultiCloudAccountService with one account at a time", () => {
  muteFailureReports();

  it(`calls its handlers exactly as createCloudAccountService does (${RUNS} sequences)`, async () => {
    const differs = async (ops: ReadonlyArray<SingleSessionOp>, seed: number) =>
      JSON.stringify(await traceSingleSession("single", ops, seed)) !==
      JSON.stringify(await traceSingleSession("multi", ops, seed));
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const ops = singleSessionOps(mulberry32(seed));
      if (!(await differs(ops, seed))) continue;
      const smallest = await shrink(ops, (candidate) => differs(candidate, seed));
      expect(await traceSingleSession("multi", smallest, seed), JSON.stringify(smallest)).toEqual(
        await traceSingleSession("single", smallest, seed),
      );
    }
  });
});

type WorldOp =
  | {
      readonly kind: "signIn" | "switch" | "signOut" | "replace";
      readonly account: string;
      readonly emit: boolean;
    }
  | { readonly kind: "emit" }
  | { readonly kind: "drain" }
  | { readonly kind: "release" }
  | { readonly kind: "relaunch"; readonly offlineFirst: boolean };

function worldOps(random: () => number): WorldOp[] {
  const accounts = ["a", "b", "c", "d", "e"].slice(0, 1 + Math.floor(random() * 5));
  const ops: WorldOp[] = [];
  const length = 1 + Math.floor(random() * 40);
  for (let index = 0; index < length; index += 1) {
    const roll = random();
    const account = pick(random, accounts);
    const emit = random() < 0.75;
    if (roll < 0.22) ops.push({ kind: "signIn", account, emit });
    else if (roll < 0.34) ops.push({ kind: "switch", account, emit });
    else if (roll < 0.48) ops.push({ kind: "signOut", account, emit });
    else if (roll < 0.54) ops.push({ kind: "replace", account, emit });
    else if (roll < 0.62) ops.push({ kind: "emit" });
    else if (roll < 0.8) ops.push({ kind: "drain" });
    else if (roll < 0.94) ops.push({ kind: "release" });
    else ops.push({ kind: "relaunch", offlineFirst: random() < 0.5 });
  }
  return ops;
}

/** Returns every isolation or liveness rule the run broke; empty when it held. */
async function checkIsolation(
  ops: ReadonlyArray<WorldOp>,
  outcomeSeed: number,
): Promise<ReadonlyArray<string>> {
  const violations: string[] = [];
  const { outcomes, gates, step, releaseAll } = makeHandlerSteps(outcomeSeed);
  const { source, emit } = makeSource();
  // Clerk's state, and the part of it the service has been shown.
  const world = { signedIn: [] as string[], current: null as string | null };
  let seen = { signedIn: [] as string[], current: null as string | null };
  // Signed in and activated: its credentials and data must stay untouched.
  const live = new Set<string>();
  const credentials = new Set<string>();
  const data = new Set<string>();
  let selected: string | null = null;

  const service = createMultiCloudAccountService<typeof source>({
    deactivate: (accountId) => {
      if (accountId === null) {
        if (live.size > 0) violations.push(`deactivate(all) while ${[...live]} signed in`);
        credentials.clear();
      } else {
        if (live.has(accountId)) violations.push(`deactivate(${accountId}) while signed in`);
        credentials.delete(accountId);
      }
    },
    cleanUp: async ({ accountId }) => {
      await step(`cleanUp:${accountId}`);
      if (accountId === null) {
        if (live.size > 0) violations.push(`cleanUp(all) while ${[...live]} signed in`);
        data.clear();
      } else {
        if (live.has(accountId)) violations.push(`cleanUp(${accountId}) while signed in`);
        data.delete(accountId);
      }
    },
    prepare: async ({ accountId }) => {
      await step(`prepare:${accountId}`);
      data.add(accountId);
    },
    activate: ({ accountId }) => {
      if (!seen.signedIn.includes(accountId)) {
        violations.push(`activate(${accountId}) after it signed out`);
      }
      credentials.add(accountId);
      live.add(accountId);
    },
    select: (accountId) => {
      if (accountId !== null && !credentials.has(accountId)) {
        violations.push(`select(${accountId}) before it is active`);
      }
      if (accountId !== null && accountId !== seen.current) {
        violations.push(`select(${accountId}) while Clerk shows ${seen.current}`);
      }
      selected = accountId;
    },
    detach: () => {
      credentials.clear();
      selected = null;
    },
  });

  const emitWorld = () => {
    seen = { signedIn: [...world.signedIn], current: world.current };
    for (const accountId of live) {
      if (!seen.signedIn.includes(accountId)) live.delete(accountId);
    }
    emit(clerk(seen.signedIn, seen.current));
  };

  let detach = service.attach(source);
  for (const op of ops) {
    switch (op.kind) {
      case "signIn":
        if (!world.signedIn.includes(op.account)) world.signedIn.push(op.account);
        world.current = op.account;
        break;
      case "switch":
        if (world.signedIn.includes(op.account)) world.current = op.account;
        break;
      case "signOut":
        world.signedIn = world.signedIn.filter((accountId) => accountId !== op.account);
        if (world.current === op.account) world.current = world.signedIn.at(-1) ?? null;
        break;
      case "replace":
        world.signedIn = [op.account];
        world.current = op.account;
        break;
      case "emit":
        emitWorld();
        break;
      case "drain":
        await settle();
        break;
      case "release":
        gates.shift()?.();
        break;
      case "relaunch":
        detach();
        detach = service.attach(source);
        // Clerk's API unreachable at launch: looks signed out, must change nothing.
        if (op.offlineFirst)
          emit({ client: { id: "client_init", signedInSessions: [] }, user: null });
        break;
    }
    if ("emit" in op && op.emit) emitWorld();
  }

  // Liveness: once every call succeeds, each signed-in account is active.
  outcomes.allSucceed = true;
  await releaseAll();
  emitWorld();
  await releaseAll();
  const expected = [...seen.signedIn].sort();
  if (JSON.stringify([...credentials].sort()) !== JSON.stringify(expected)) {
    violations.push(`credentials for [${[...credentials]}] but signed in [${expected}]`);
  }
  if (selected !== seen.current) {
    violations.push(`selected ${selected} but Clerk shows ${seen.current}`);
  }
  for (const accountId of expected) {
    if (!data.has(accountId)) violations.push(`${accountId} was never prepared`);
  }
  const state = service.getState();
  if (
    state._tag !== "Observed" ||
    state.accounts.some((account) => account.status !== "Active") ||
    state.accounts.length !== expected.length
  ) {
    violations.push(`ended in ${JSON.stringify(state)}`);
  }
  return violations;
}

describe("createMultiCloudAccountService with 1 to 5 accounts", () => {
  muteFailureReports();

  it(`never touches a signed-in account and activates every one (${RUNS} sequences)`, async () => {
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const ops = worldOps(mulberry32(seed));
      if ((await checkIsolation(ops, seed)).length === 0) continue;
      const smallest = await shrink(
        ops,
        async (candidate) => (await checkIsolation(candidate, seed)).length > 0,
      );
      expect(
        await checkIsolation(smallest, seed),
        `seed ${seed}: ${JSON.stringify(smallest)}`,
      ).toEqual([]);
    }
  });
});
