import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bind a real socket the flood can fill.
import * as NodeHttp from "node:http";

// 25 MB of pings: past every socket buffer, and harmless if the server queues all the replies.
const PING_COUNT = 200_000;

it.live("drops a client that floods pings without reading the replies", () =>
  Effect.gen(function* () {
    const outcome = yield* Deferred.make<"client dropped" | "every reply queued">();
    const route = HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const socket = yield* request.upgrade;
        const reader = yield* socket.reader;
        yield* reader.pull.pipe(Effect.forever, Effect.ignore);
        return HttpServerResponse.empty();
      }).pipe(Effect.scoped, Effect.ensuring(Deferred.succeed(outcome, "client dropped"))),
    );
    const context = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
        ),
      ),
    );
    const { address } = Context.get(context, HttpServer.HttpServer);
    const client = yield* Effect.acquireRelease(
      Effect.sync(
        () => new WebSocket(`${HttpServer.formatAddress(address).replace(/^http/, "ws")}/ws`),
      ),
      (socket) => Effect.sync(() => socket.terminate()),
    );
    // The server resets the connection, which `ws` reports as an error.
    client.on("error", () => undefined);
    client.once("open", () => {
      client.pause();
      const payload = Buffer.alloc(125);
      let sent = 0;
      const ping = (error?: Error | null) => {
        if (error) return;
        if (sent++ < PING_COUNT) client.ping(payload, undefined, ping);
        else Deferred.doneUnsafe(outcome, Effect.succeed("every reply queued" as const));
      };
      ping();
    });
    expect(yield* Deferred.await(outcome)).toBe("client dropped");
  }).pipe(Effect.scoped),
);
