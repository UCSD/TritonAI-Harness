import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { CredentialError, ThreadId, TurnItemId, type CredentialRequest } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ManageCredentialsInput } from "@t3tools/contracts";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeCredentials } from "./CustomCredentials.ts";
import {
  credentialDestination,
  credentialTarget,
  executeCredentialRequest,
  reflectsCredential,
  sendCredentialRequest,
} from "./credentialHttp.ts";

const decodeManagementInput = Schema.decodeUnknownSync(ManageCredentialsInput);

const fields = {
  name: "reports",
  description: "Campus reports",
  destination: "https://api.example.org/v1/reports",
  header: "Authorization",
};
const secret = "synthetic+example/key=";
const read = {
  name: fields.name,
  url: fields.destination + "?page=1",
  header: fields.header,
  method: "GET",
} as const;
const threadId = ThreadId.make("reports-thread");

const setup = Effect.gen(function* () {
  const stored = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const valueReads: string[] = [];
  const store = ServerSecretStore.ServerSecretStore.of({
    get: (key) =>
      Effect.sync(() => {
        if (key.startsWith("custom-credential--value--")) valueReads.push(key);
        return Option.fromUndefinedOr(stored.get(key));
      }),
    set: (key, bytes) => Effect.sync(() => void stored.set(key, bytes)),
    create: (key, bytes) =>
      Effect.sync(() => {
        expect(stored.has(key)).toBe(false);
        stored.set(key, bytes);
      }),
    remove: (key) => Effect.sync(() => void stored.delete(key)),
    getOrCreateRandom: () => Effect.die("unused"),
  });
  const service = yield* makeCredentials(store, (url, input, header, value, check) =>
    Effect.gen(function* () {
      yield* check;
      expect(header).toBe("Authorization");
      expect(value).toBe(secret);
      calls.push(input.method + " " + url.href);
      return { status: 200, body: "ok" };
    }),
  );
  const [entry] = yield* service.manage({ action: "create", name: fields.name, value: secret });
  const revision = { id: entry!.id, revision: entry!.revision };
  let seq = 0;
  const start = Effect.fn(function* (input: CredentialRequest = read, id = threadId, owner = id) {
    const turnItemId = TurnItemId.make("card-" + ++seq);
    const shown = yield* Deferred.make<void>();
    const events: string[] = [];
    const fiber = yield* service
      .request(
        {
          threadId: id,
          ownerThreadId: owner,
          turnItemId,
          active: Effect.void,
          record: (_, _scope, status) =>
            Effect.gen(function* () {
              events.push(status);
              if (status === "pending") yield* Deferred.succeed(shown, undefined);
            }),
        },
        input,
      )
      .pipe(Effect.forkChild);
    const review = (
      action: "preview" | "once" | "session" | "thread" | "deny",
      owner = id,
      client = "desktop",
    ) => service.review({ threadId: owner, turnItemId, action }, client);
    return { fiber, review, shown: Deferred.await(shown), events };
  });
  return { service, store, stored, calls, valueReads, entry: entry!, revision, start };
}).pipe(Effect.provide(NodeCrypto.layer));

it.effect("stores only secret metadata in the index and removes superseded values", () =>
  Effect.gen(function* () {
    const { entry, service, stored, revision } = yield* setup;
    expect(Object.keys(entry)).not.toContain("value");
    expect(new TextDecoder().decode(stored.get("custom-credential--index"))).not.toContain(secret);
    expect([...stored.keys()].every((k) => k.startsWith("custom-credential--"))).toBe(true);
    expect(entry).not.toHaveProperty("destination");
    expect(entry).not.toHaveProperty("header");
    const [rotated] = yield* service.manage({
      action: "edit",
      name: fields.name,
      ...revision,
      value: "replacement",
    });
    expect(rotated!.revision).not.toBe(revision.revision);
    expect(stored.size).toBe(2);
    yield* Effect.flip(service.manage({ action: "delete", ...revision }));
    yield* service.manage({ action: "delete", id: entry.id, revision: rotated!.revision });
    expect(yield* service.list).toEqual([]);
    expect(stored.size).toBe(1);
  }),
);

it.effect("retries removal after a restart without deleting any live revision", () =>
  Effect.gen(function* () {
    for (const action of ["delete", "edit"] as const) {
      const { store, stored, revision } = yield* setup;
      const oldKey = "custom-credential--value--" + revision.revision;
      const fault = new ServerSecretStore.SecretStoreRemoveError({
        resource: "retired revision",
        cause: new Error("read-only"),
      });
      const offline = yield* makeCredentials({ ...store, remove: () => Effect.fail(fault) });
      yield* Effect.flip(
        offline.manage(
          action === "delete"
            ? { action, ...revision }
            : { action, ...revision, name: fields.name, value: "replacement" },
        ),
      );
      expect(stored.has(oldKey)).toBe(true);
      expect((yield* offline.list).some((entry) => entry.revision === revision.revision)).toBe(
        false,
      );
      const restarted = yield* makeCredentials(store);
      yield* restarted.sweepRetired;
      yield* restarted.sweepRetired;
      expect(stored.has(oldKey)).toBe(false);
      const entries = yield* restarted.list;
      expect(entries).toHaveLength(action === "edit" ? 1 : 0);
      if (action === "edit") {
        const value = stored.get("custom-credential--value--" + entries[0]!.revision);
        expect(new TextDecoder().decode(value)).toBe("replacement");
      }
    }
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("only removes an unpublished replacement after an index write error", () =>
  Effect.gen(function* () {
    for (const published of [false, true]) {
      const { store, stored, revision } = yield* setup;
      const fault = new ServerSecretStore.SecretStorePersistError({ resource: "index" });
      const service = yield* makeCredentials({
        ...store,
        set: (key, bytes) =>
          (published ? store.set(key, bytes) : Effect.void).pipe(
            Effect.andThen(Effect.fail(fault)),
          ),
      });
      yield* Effect.flip(
        service.manage({
          action: "edit",
          ...revision,
          name: fields.name,
          value: "replacement",
        }),
      );
      const [listed] = yield* service.list;
      const value = stored.get("custom-credential--value--" + listed!.revision);
      expect(new TextDecoder().decode(value)).toBe(published ? "replacement" : secret);
      const restarted = yield* makeCredentials(store);
      yield* restarted.sweepRetired;
      expect(stored.size).toBe(2);
      expect(stored.has("custom-credential--value--" + revision.revision)).toBe(!published);
    }
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "accepts names with spaces, short values and multiline text without making them HTTP headers",
  () =>
    Effect.gen(function* () {
      const { service, stored, start, calls } = yield* setup;
      for (const [name, value] of [
        ["File PIN", "001"],
        ["Clé de test", "  line one\nline two\n"],
      ] as const) {
        const data = decodeManagementInput({
          action: "create",
          name,
          value,
        });
        const entries = yield* service.manage(data);
        const item = entries.find((e) => e.name === name)!;
        expect(
          new TextDecoder().decode(stored.get("custom-credential--value--" + item.revision)),
        ).toBe(value);
        expect(item).not.toHaveProperty("value");
        const blocked = yield* start({ ...read, name });
        yield* blocked.shown;
        yield* blocked.review("preview");
        yield* blocked.review("once");
        expect((yield* Effect.flip(Fiber.join(blocked.fiber))).message).toMatch(/HTTP header/);
      }
      expect(calls).toEqual([]);
    }),
);

it.effect(
  "shares approved reads with local children but binds the host, path, header, client preview and expiry",
  () =>
    Effect.gen(function* () {
      const { start, calls } = yield* setup;
      const first = yield* start();
      yield* first.shown;
      yield* first.review("preview");
      yield* Effect.flip(first.review("session", threadId, "phone"));
      yield* first.review("session");
      yield* Fiber.join(first.fiber);
      const child = yield* start(
        { ...read, url: fields.destination + "?page=2" },
        ThreadId.make("child"),
        threadId,
      );
      yield* Fiber.join(child.fiber);
      expect(child.events).toEqual([]);
      for (const changes of [
        { url: "https://other.example.org/v1/reports" },
        { url: fields.destination + "/more" },
        { header: "X-API-Key" },
      ]) {
        const other = yield* start({ ...read, ...changes });
        yield* other.shown;
        yield* other.review("deny");
        yield* Effect.flip(Fiber.join(other.fiber));
      }
      yield* TestClock.adjust("4 hours");
      const expired = yield* start();
      yield* expired.shown;
      yield* expired.review("preview");
      yield* expired.review("thread");
      yield* Fiber.join(expired.fiber);
      yield* TestClock.adjust("5 hours");
      const later = yield* start();
      yield* Fiber.join(later.fiber);
      expect(calls).toHaveLength(4);
    }),
);

it.effect("denied and interrupted child requests never retrieve the saved value", () =>
  Effect.gen(function* () {
    const { start, service, valueReads, calls } = yield* setup;
    const child = ThreadId.make("requesting-child");
    for (const action of ["deny", "settle"] as const) {
      const call = yield* start(read, child, threadId);
      yield* call.shown;
      yield* call.review("preview");
      if (action === "deny") yield* call.review("deny");
      else service.endSession(threadId);
      yield* Effect.flip(Fiber.join(call.fiber));
      yield* Effect.flip(call.review("once"));
    }
    expect(valueReads).toEqual([]);
    expect(calls).toEqual([]);
  }),
);

it.effect(
  "a session permits pagination but never another thread, a write, a reset or a revoked session",
  () =>
    Effect.gen(function* () {
      const { service, start, calls, revision } = yield* setup;
      const first = yield* start();
      yield* first.shown;
      // The stored card omits the query, so nothing can be approved before it was fetched.
      yield* Effect.flip(first.review("session"));
      yield* Effect.flip(first.review("once"));
      expect(yield* first.review("preview")).toEqual({ url: fields.destination + "?page=1" });
      yield* Effect.flip(first.review("session", ThreadId.make("child")));
      yield* first.review("session");
      yield* Fiber.join(first.fiber);
      yield* Effect.flip(first.review("once"));
      const second = yield* start({ ...read, url: fields.destination + "?page=2" });
      yield* Fiber.join(second.fiber);
      expect(second.events).toEqual([]);
      const child = yield* start(read, ThreadId.make("child"));
      yield* child.shown;
      yield* child.review("deny");
      yield* Effect.flip(Fiber.join(child.fiber));
      const write = yield* start({ ...read, method: "POST", body: '{"publish":true}' });
      yield* write.shown;
      expect((yield* write.review("preview"))?.body).toBe('{"publish":true}');
      yield* Effect.flip(write.review("session"));
      yield* write.review("once");
      yield* Fiber.join(write.fiber);
      const retry = yield* start({ ...read, method: "POST" });
      yield* retry.shown;
      yield* Fiber.interrupt(retry.fiber);
      expect(retry.events).toEqual(["pending", "cancelled"]);
      service.endSession(threadId);
      const reset = yield* start();
      yield* reset.shown;
      yield* reset.review("preview");
      yield* reset.review("session");
      yield* Fiber.join(reset.fiber);
      yield* service.manage({ action: "revoke", ...revision });
      const after = yield* start();
      yield* after.shown;
      yield* after.review("deny");
      yield* Effect.flip(Fiber.join(after.fiber));
      expect(calls.map((x) => x.slice(0, 4).trim())).toEqual(["GET", "GET", "POST", "GET"]);
    }),
);

it.effect("cancels pending requests on expiry or rotation without dispatching", () =>
  Effect.gen(function* () {
    const { start, service, calls, revision } = yield* setup;
    const timed = yield* start();
    yield* timed.shown;
    yield* TestClock.adjust("5 minutes");
    yield* Effect.flip(Fiber.join(timed.fiber));
    yield* Effect.flip(timed.review("once"));
    const changed = yield* start();
    yield* changed.shown;
    yield* service.manage({ action: "edit", name: fields.name, ...revision, value: "rotated" });
    yield* Effect.flip(Fiber.join(changed.fiber));
    yield* Effect.flip(changed.review("once"));
    expect(calls).toEqual([]);
  }),
);

it.effect("a read approved in a child covers its parent and local siblings", () =>
  Effect.gen(function* () {
    const { start, calls } = yield* setup;
    const first = yield* start(read, ThreadId.make("first-child"), threadId);
    yield* first.shown;
    yield* first.review("preview");
    yield* first.review("thread");
    yield* Fiber.join(first.fiber);
    for (const caller of [threadId, ThreadId.make("sibling")]) {
      const reused = yield* start(read, caller, threadId);
      yield* Fiber.join(reused.fiber);
      expect(reused.events).toEqual([]);
    }
    expect(calls).toHaveLength(3);
  }),
);

it.effect(
  "preserves saved restrictions through rotation and revocation of an older credential",
  () =>
    Effect.gen(function* () {
      const { service, stored, entry, revision } = yield* setup;
      stored.set(
        "custom-credential--index",
        new TextEncoder().encode(JSON.stringify([{ ...entry, ...fields }])),
      );
      const [edited] = yield* service.manage({
        action: "edit",
        ...revision,
        name: fields.name,
        value: "new-value",
      });
      const [revoked] = yield* service.manage({
        action: "revoke",
        id: entry.id,
        revision: edited!.revision,
      });
      expect(credentialTarget(revoked!, read)?.href).toBe(read.url);
      expect(credentialTarget(revoked!, { ...read, header: "X-API-Key" })).toBeUndefined();
      expect(
        credentialTarget(revoked!, { ...read, url: "https://other.example.org/v1/reports" }),
      ).toBeUndefined();
      expect(
        credentialTarget(revoked!, { ...read, url: "https://api.example.org/other" }),
      ).toBeUndefined();
    }),
);

it.effect("rejects destination changes and dangerous paths before sending", () =>
  Effect.gen(function* () {
    const { entry } = yield* setup;
    for (const url of [
      "http://api.example.org",
      "https://someone@api.example.org",
      "https://api.example.org/../admin",
      "https://api.example.org/?token=1",
      "https://localhost/api",
      "https://dev.localhost/api",
      "https://127.0.0.1/api",
      "https://2130706433/api",
      "https://10.1.2.3/api",
      "https://169.254.169.254/",
      "https://[::1]/api",
      "https://[::ffff:127.0.0.1]/api",
      "https://localhost./api",
      "https://dev.LOCALHOST./api",
    ])
      expect(credentialDestination(url, "Authorization")).toBeUndefined();
    for (const header of [
      "Cookie",
      "Host",
      "X-HTTP-Method-Override",
      "Proxy-Authorization",
      "X-Forwarded-Host",
    ])
      expect(credentialDestination(fields.destination, header)).toBeUndefined();
    for (const path of [
      "//other.example.org/",
      "/v1/reports-other",
      "/v1/reports/../admin",
      "/v1/reports/%2e%2e",
      "/v1/reports/%2Fadmin",
      "/v1/reports\\admin",
      "/v1/reports#x",
    ])
      expect(
        credentialTarget(
          { ...entry, ...fields },
          { ...read, url: "https://api.example.org" + path },
        ),
      ).toBeUndefined();
    expect(credentialTarget(entry, { ...read, body: "{}" })).toBeUndefined();
    const failure = yield* Effect.flip(
      sendCredentialRequest(
        new URL("https://127.0.0.1/"),
        read,
        fields.header,
        secret,
        Effect.void,
      ),
    );
    expect(failure).toBeInstanceOf(CredentialError);
    expect(failure.message).not.toContain(secret);
  }),
);

it("withholds literal, escaped and encoded reflections", () => {
  for (const value of [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret).toString("base64"),
    Buffer.from("Bearer " + secret).toString("base64url"),
    secret.replaceAll("/", "\\/"),
    secret.replace(/[+/=]/gu, (c) => "%" + c.charCodeAt(0).toString(16)),
    encodeURIComponent(JSON.stringify({ auth: "Bearer " + secret })),
    // Base64 of a longer string holds the key at any of three alignments.
    Buffer.from(secret + '"').toString("base64"),
    Buffer.from("X-API-Key: " + secret + "\r\n").toString("base64"),
    Buffer.from('{"key":"' + secret + '"}')
      .toString("base64url")
      .replace(/(.{16})/gu, "$1\r\n"),
    JSON.stringify({
      wrapped: Buffer.from("Bearer " + secret)
        .toString("base64")
        .replace(/(.{12})/gu, "$1\n"),
    }),
    Buffer.from(secret).toString("hex"),
    Buffer.from(secret).toString("hex").toUpperCase(),
    secret.toUpperCase(),
    secret.replace(/[+/=]/gu, (c) => "\\x" + c.charCodeAt(0).toString(16)),
  ])
    expect(reflectsCredential("echo " + value, secret), value).toBe(true);
  const marked = `a<b>&"c'd!e`;
  for (const value of [
    JSON.stringify(marked).replace(/[<>&]/gu, (c) => "\\u00" + c.charCodeAt(0).toString(16)),
    "a&lt;b&gt;&amp;&quot;c&#39;d!e",
    "a&#x3C;b&#x3e;&AMP;&quot;c&apos;d&#33;e",
    "a%3Cb%3E%26%22c%27d%21e",
    "a&#60b&#62&amp&quot;c&#39d!e",
  ])
    expect(reflectsCredential('{"echo":"' + value + '"}', marked), value).toBe(true);
  expect(reflectsCredential("report data", secret)).toBe(false);
  const ordinary = JSON.stringify({
    reports: [{ id: "c3ludGhldGlj", title: "Synthetic example", key: "public/example+1=" }],
    next: "https://api.example.org/v1/reports?page=2",
  });
  expect(reflectsCredential(ordinary, secret)).toBe(false);
});

it.effect("adds only the bound header and never returns headers, redirects or reflected keys", () =>
  Effect.gen(function* () {
    const target = new URL("https://1.1.1.1/v1/reports?page=1");
    const requests: Array<{
      method: string;
      authorization: string | undefined;
      apiKey: string | undefined;
    }> = [];
    let status = 201;
    let body = "created";
    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        expect(url.href).toBe(target.href);
        requests.push({
          method: request.method,
          authorization: request.headers.authorization,
          apiKey: request.headers["x-api-key"],
        });
        return HttpClientResponse.fromWeb(
          request,
          new Response(body, {
            status,
            headers: { location: "https://else.example.org", "x-echo": secret },
          }),
        );
      }),
    );
    const execute = (header: string) =>
      executeCredentialRequest(
        target,
        { ...read, method: "POST", body: "{}" },
        header,
        secret,
        Effect.void,
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
    expect(yield* execute("Authorization")).toEqual({ status: 201, body: "created" });
    status = 307;
    expect((yield* Effect.flip(execute("X-API-Key"))).message).toMatch(/redirect/i);
    status = 403;
    body = encodeURIComponent(secret);
    const failure = yield* Effect.flip(execute("X-API-Key"));
    expect(failure.message).toMatch(/withheld/);
    expect(failure.message).not.toContain(body);
    expect(requests).toEqual([
      { method: "POST", authorization: "Bearer " + secret, apiKey: undefined },
      { method: "POST", authorization: undefined, apiKey: secret },
      { method: "POST", authorization: undefined, apiKey: secret },
    ]);
  }),
);
