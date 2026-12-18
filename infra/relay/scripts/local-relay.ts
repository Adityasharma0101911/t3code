/**
 * Local relay (`vp run local`, reads .env.local): real routes and Clerk verification, PGlite in
 * memory, state lost on restart. Every other outside service (tunnels, push, email, T3 Chat)
 * stays the story harness's fake, so Clerk is the only host it reaches.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes Node's createServer.
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";

import * as IdentityProvider from "../src/auth/IdentityProvider.ts";
import { makeRelayTestContext } from "../testkit/story/Boundaries.ts";

const main = Effect.gen(function* () {
  const port = yield* Config.Port("LOCAL_RELAY_PORT").pipe(Config.withDefault(8787));
  // Clients must use this exact origin: the relay checks it as the issuer of every link proof.
  const relayUrl = `http://127.0.0.1:${port}`;
  const relay = yield* makeRelayTestContext({
    config: {
      relayIssuer: relayUrl,
      clerkSecretKey: yield* Config.Redacted("CLERK_SECRET_KEY"),
      clerkPublishableKey: yield* Config.String("CLERK_PUBLISHABLE_KEY"),
      clerkJwtAudience: yield* Config.String("CLERK_JWT_AUDIENCE").pipe(
        Config.withDefault("t3-code-relay"),
      ),
    },
    identity: IdentityProvider.layerClerk,
  });
  yield* Effect.logInfo(`Local relay listening on ${relayUrl}`);
  return yield* Layer.launch(
    HttpServer.serve(
      Effect.provide(relay.httpEffect, relay.runtimeContext),
      HttpMiddleware.logger,
    ).pipe(Layer.provide(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port }))),
  );
});

NodeRuntime.runMain(Effect.scoped(main));
