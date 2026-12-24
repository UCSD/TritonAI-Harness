import {
  CredentialError,
  CustomCredential,
  type CredentialPreview,
  type CredentialRequest,
  type ManageCredentialsInput,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ReviewCredentialInput,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";

import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { AgentThreadWrites } from "../orchestration-v2/ThreadManagementService.ts";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { credentialTarget, sendCredentialRequest } from "./credentialHttp.ts";

// The encrypted index holds policy only. Values have immutable, server-generated addresses.
const INDEX = "custom-credential--index";
const address = (revision: string) => "custom-credential--value--" + revision;
const entriesSchema = Schema.Array(CustomCredential);
const indexWithRetirements = Schema.Struct({
  entries: entriesSchema,
  retired: Schema.Array(CustomCredential.fields.revision),
});
// Existing indexes are plain arrays. Keep that format when there's no cleanup to retry.
const indexSchema = Schema.fromJsonString(Schema.Union([entriesSchema, indexWithRetirements]));
const decodeIndex = Schema.decodeUnknownEffect(indexSchema);
const encodeIndex = Schema.encodeEffect(indexSchema);
const fail = (message: string) => new CredentialError({ message });
const unavailable = () => fail("Credential storage is unavailable.");
const stale = () => fail("This credential or request changed. Refresh and try again.");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Decision = Exclude<ReviewCredentialInput["action"], "preview"> | "cancelled";
interface Caller {
  readonly threadId: ThreadId;
  readonly ownerThreadId: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly active: Effect.Effect<void, CredentialError>;
  readonly record: (
    entry: CustomCredential,
    scope: string,
    status: "pending" | "declined" | "saved" | "cancelled",
  ) => Effect.Effect<void, CredentialError>;
}
interface Pending {
  readonly threadId: ThreadId;
  readonly ownerThreadId: ThreadId;
  readonly revision: string;
  readonly preview: CredentialPreview;
  readonly read: boolean;
  readonly decision: Deferred.Deferred<Decision>;
  /** The card holds no query or body, so an approval counts only after a client fetched them. */
  readonly previewedBy: Set<string>;
}
interface Grant {
  readonly threadId: ThreadId;
  readonly revision: string;
  readonly scope: string;
  readonly header: string;
  readonly until: number;
}

export function isCredentialTurn(
  threadId: ThreadId,
  run: Pick<OrchestrationV2Run, "id" | "userMessageId" | "requestedAt">,
  {
    messages,
    contextTransfers,
  }: Pick<OrchestrationV2ThreadProjection, "messages" | "contextTransfers">,
  agentWrites: AgentThreadWrites,
  delegatedBy: ThreadId | undefined,
) {
  if (agentWrites.since(threadId, DateTime.toEpochMillis(run.requestedAt))) return false;
  return !(
    !messages.some((message) => message.id === run.userMessageId) ||
    // An agent can fork or merge another thread's context into the user's next turn. A
    // delegated task's result or a provider switch is the turn's own work.
    contextTransfers.some(
      (transfer) =>
        (transfer.type === "fork" || transfer.type === "merge_back") &&
        transfer.targetRunId === run.id &&
        transfer.createdBy !== "user",
    ) ||
    messages.some((message) => {
      if (
        message.scheduledTaskId ||
        message.workflowScript ||
        message.linkedSender ||
        message.notification ||
        message.delegatedCompletion ||
        message.idleCompaction ||
        message.context?.guest
      )
        return true;
      // The parent sends the initial task. Only that message is covered by the
      // delegation. Steers and other inputs need their own user provenance.
      if (
        delegatedBy &&
        message.id === run.userMessageId &&
        message.senderThreadId === delegatedBy &&
        message.createdBy === "agent" &&
        message.creationSource === "mcp"
      )
        return false;
      return (
        !message.submittedByCredentialManager ||
        message.senderThreadId ||
        message.createdBy !== "user" ||
        (message.creationSource !== "web" && message.creationSource !== "mobile")
      );
    })
  );
}

export const makeCredentials = Effect.fn("Credentials.make")(function* (
  store: ServerSecretStore.ServerSecretStore["Service"],
  send: typeof sendCredentialRequest = sendCredentialRequest,
) {
  const lock = yield* Semaphore.make(1);
  const random = yield* SecureRandom.SecureRandom;
  const pending = new Map<TurnItemId, Pending>();
  const grants = new Set<Grant>();
  const running = new Set<{
    threadId: ThreadId;
    ownerThreadId: ThreadId;
    revision: string;
    cancelled: boolean;
  }>();
  const invalidate = (
    matches: (item: Pick<Grant, "threadId" | "revision"> & { ownerThreadId?: ThreadId }) => boolean,
  ) => {
    for (const grant of grants) if (matches(grant)) grants.delete(grant);
    for (const call of running) if (matches(call)) call.cancelled = true;
    for (const item of pending.values())
      if (matches(item)) Deferred.doneUnsafe(item.decision, Effect.succeed("cancelled"));
  };
  const endSession = (threadId: ThreadId) =>
    invalidate((item) => item.threadId === threadId || item.ownerThreadId === threadId);
  const readIndex = Effect.gen(function* () {
    const index = yield* store.get(INDEX);
    const data = Option.isNone(index) ? [] : yield* decodeIndex(decoder.decode(index.value));
    return "retired" in data ? data : { entries: data, retired: [] };
  }).pipe(Effect.mapError(unavailable));
  const list = readIndex.pipe(Effect.map((index) => index.entries));
  const publish = (entries: ReadonlyArray<CustomCredential>, retired: ReadonlyArray<string>) =>
    encodeIndex(retired.length ? { entries, retired } : entries).pipe(
      Effect.flatMap((json) => store.set(INDEX, encoder.encode(json))),
      Effect.mapError(unavailable),
    );
  // Retire the old revision in the same atomic update that revokes its access. Removal is
  // idempotent, so a crash before clearing the record only causes an extra attempt.
  const removeRetired = Effect.fn("Credentials.removeRetired")(function* ({
    entries,
    retired,
  }: typeof indexWithRetirements.Type) {
    const remaining: string[] = [];
    for (const revision of retired) {
      if (entries.some((entry) => entry.revision === revision)) continue;
      if (!(yield* Effect.isSuccess(store.remove(address(revision))))) remaining.push(revision);
    }
    if (remaining.length !== retired.length) yield* publish(entries, remaining).pipe(Effect.ignore);
    return remaining;
  });
  const sweepRetired = readIndex.pipe(
    Effect.flatMap(removeRetired),
    Effect.asVoid,
    lock.withPermits(1),
  );
  const read = (entry: CustomCredential) =>
    store.get(address(entry.revision)).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(unavailable()),
          onSome: (bytes: Uint8Array) => Effect.succeed(bytes),
        }),
      ),
    );
  const manage = Effect.fn("Credentials.manage")(
    function* (input: ManageCredentialsInput) {
      const { entries, retired } = yield* readIndex;
      if (input.action === "list") return entries;
      const current =
        input.action === "create"
          ? undefined
          : entries.find((entry) => entry.id === input.id && entry.revision === input.revision);
      if (input.action !== "create" && !current) return yield* stale();
      const next = entries.filter((entry) => entry !== current);
      let replacement: CustomCredential | undefined;
      if (input.action !== "delete") {
        const edit = input.action === "edit" || input.action === "create" ? input : undefined;
        const name = (edit?.name ?? current!.name).trim();
        if (!name || /[\p{Cc}\p{Cf}]/u.test(name))
          return yield* fail("Enter a secret name without control characters.");
        if (next.some((entry) => entry.name.toLowerCase() === name.toLowerCase()))
          return yield* fail("Choose a unique secret name.");
        const now = DateTime.formatIso(yield* DateTime.now);
        replacement = {
          ...current,
          id: current?.id ?? (yield* random.uuidV4().pipe(Effect.mapError(unavailable))),
          revision: yield* random.uuidV4().pipe(Effect.mapError(unavailable)),
          name,
          createdAt: current?.createdAt ?? now,
          updatedAt: now,
        };
        const bytes = edit?.value ? encoder.encode(edit.value) : yield* read(current!);
        yield* store
          .create(address(replacement.revision), bytes)
          .pipe(Effect.mapError(unavailable));
        next.push(replacement);
      }
      // Publish after the new value exists. Until publication the old revision remains usable.
      const created = replacement;
      const retiring = current ? [...retired, current.revision] : retired;
      yield* publish(next, retiring).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            // A permission or directory sync error can follow the atomic rename.
            // Only discard a staged value if the index proves it is unused.
            const published = yield* Effect.option(list);
            if (
              current &&
              (Option.isNone(published) ||
                !published.value.some((item) => item.revision === current.revision))
            ) {
              invalidate((item) => item.revision === current.revision);
            }
            if (
              created &&
              Option.isSome(published) &&
              !published.value.some((item) => item.revision === created.revision)
            ) {
              yield* store.remove(address(created.revision)).pipe(Effect.ignore);
            }
          }),
        ),
      );
      if (current) {
        invalidate((item) => item.revision === current.revision);
        const remaining = yield* removeRetired({ entries: next, retired: retiring });
        if (remaining.includes(current.revision))
          return yield* fail(
            "Access was revoked. Harness will retry removing the old encrypted value.",
          );
      }
      return next;
    },
    (effect) => effect.pipe(Effect.uninterruptible, lock.withPermits(1)),
  );

  const review = Effect.fn("Credentials.review")(function* (
    input: ReviewCredentialInput,
    clientId: string,
  ) {
    const item = pending.get(input.turnItemId);
    if (
      !item ||
      item.threadId !== input.threadId ||
      ((input.action === "session" || input.action === "thread") && !item.read)
    )
      return yield* stale();
    if (input.action === "preview") {
      item.previewedBy.add(clientId);
      return item.preview;
    }
    if (input.action !== "deny" && !item.previewedBy.has(clientId)) return yield* stale();
    if (!(yield* Deferred.succeed(item.decision, input.action))) return yield* stale();
    return null;
  });

  const request = Effect.fn("Credentials.request")(function* (
    caller: Caller,
    input: CredentialRequest,
  ) {
    const entry = (yield* list).find((item) => item.name === input.name);
    if (!entry) return yield* fail("Unknown secret. Configure it in Settings → Secrets.");
    const target = credentialTarget(entry, input);
    if (!target)
      return yield* fail(
        "Use a public HTTPS URL and an allowed authentication header. Check any saved destination restriction. Only writes accept a JSON body.",
      );
    const readOnly = input.method === "GET" || input.method === "HEAD";
    const { threadId, turnItemId, ownerThreadId } = caller;
    const scope = target.origin + target.pathname;
    const header = input.header.toLowerCase();
    const call = { threadId, ownerThreadId, revision: entry.revision, cancelled: false };
    let validUntil = Infinity;
    const check = Effect.gen(function* () {
      yield* caller.active;
      const entries = yield* list;
      if (
        call.cancelled ||
        (yield* Clock.currentTimeMillis) >= validUntil ||
        !entries.some((item) => item.revision === entry.revision)
      )
        return yield* stale();
    });
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => running.add(call)),
      () =>
        Effect.gen(function* () {
          yield* check;
          const now = yield* Clock.currentTimeMillis;
          for (const grant of grants) if (grant.until <= now) grants.delete(grant);
          const grant = readOnly
            ? [...grants].find(
                (g) =>
                  g.threadId === ownerThreadId &&
                  g.scope === scope &&
                  g.header === header &&
                  g.revision === entry.revision,
              )
            : undefined;
          let remember = false;
          if (grant) {
            validUntil = grant.until;
          } else {
            const decision = yield* Deferred.make<Decision>();
            const wait = Deferred.await(decision).pipe(
              Effect.raceFirst(
                Effect.forever(Effect.sleep("2 seconds").pipe(Effect.andThen(caller.active))),
              ),
              Effect.timeoutOption("5 minutes"),
              Effect.map(Option.getOrElse(() => "cancelled" as const)),
            );
            const answer = yield* Effect.acquireUseRelease(
              Effect.sync(() =>
                pending.set(turnItemId, {
                  threadId,
                  ownerThreadId,
                  revision: entry.revision,
                  read: readOnly,
                  preview: {
                    url: target.href,
                    ...(input.body === undefined ? {} : { body: input.body }),
                  },
                  decision,
                  previewedBy: new Set(),
                }),
              ),
              () =>
                Effect.gen(function* () {
                  yield* caller.record(entry, scope, "pending");
                  const reply = yield* wait;
                  yield* check;
                  yield* caller.record(
                    entry,
                    scope,
                    reply === "once" || reply === "session" || reply === "thread"
                      ? "saved"
                      : reply === "deny"
                        ? "declined"
                        : "cancelled",
                  );
                  return reply;
                }),
              (_, exit) =>
                Effect.gen(function* () {
                  pending.delete(turnItemId);
                  if (exit._tag === "Failure")
                    yield* caller.record(entry, scope, "cancelled").pipe(Effect.ignore);
                }),
            );
            if (answer !== "once" && answer !== "session" && answer !== "thread")
              return yield* fail(
                "Credential use was declined or expired. Do not retry without user direction.",
              );
            remember = (answer === "session" || answer === "thread") && readOnly;
            if (answer === "session")
              validUntil = (yield* Clock.currentTimeMillis) + 4 * 60 * 60 * 1000;
          }
          yield* check;
          // A vault value can be arbitrary text. Only single-line tokens work in HTTP.
          const secret = decoder.decode(yield* read(entry));
          if (!/^[\x21-\x7e]{8,4096}$/u.test(secret))
            return yield* fail("This secret cannot be used as an HTTP header.");
          yield* check;
          if (remember)
            grants.add({
              threadId: ownerThreadId,
              revision: entry.revision,
              scope,
              header,
              until: validUntil,
            });
          const response = yield* send(target, input, input.header, secret, check);
          yield* check;
          return response;
        }),
      () => Effect.sync(() => running.delete(call)),
    );
  });
  return { manage, review, request, list, endSession, sweepRetired };
});
