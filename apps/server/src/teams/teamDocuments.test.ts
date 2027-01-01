import { describe, expect, it } from "@effect/vitest";
import { TeamsError, type TeamStorageCommand } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { teamDailyPath } from "../memory/teamDaily.ts";
import {
  executeDocument,
  type TeamDailyWriteCommand,
  type TeamSkillFilesCommand,
} from "./teamDocuments.ts";

const actor = "a".repeat(43);
const teamId = "11111111-1111-4111-a111-111111111111";
const device = "22222222-2222-4222-a222-222222222222";
const record = "33333333-3333-4333-a333-333333333333";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeFolder = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String })),
);
const publish = {
  action: "publish",
  teamId,
  recordId: record,
  deviceId: device,
  kind: "sop",
  title: "Onboarding",
  project: "Staff",
  text: "Check access first.",
} as const;
type Item = {
  id: string;
  parent: string;
  name: string;
  folder: boolean;
  text: string;
  version: number;
  remote?: boolean;
};
function fixture() {
  const items = new Map<string, Item>();
  let nextItemId = 0;
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const downloads: HttpClientRequest.HttpClientRequest[] = [];
  let allowed = true;
  let downloadHost = "example.sharepoint.com";
  let afterDownload = () => {};
  let beforeWrite = () => {};
  let beforeFolderCreate = (_name: string) => {};
  let hideSuccessfulWrite = false;
  let refusedDelete: RegExp | null = null;
  const etag = (item: Item) => `"${item.id}-${item.version}"`;
  const metadata = (item: Item) => ({
    id: item.id,
    name: item.name,
    parentReference: { id: item.parent },
    eTag: etag(item),
    size: new TextEncoder().encode(item.text).byteLength,
    ...(item.folder
      ? { folder: {} }
      : {
          file: {},
          "@microsoft.graph.downloadUrl": `https://${downloadHost}/download/${item.id}`,
        }),
    ...(item.remote ? { remoteItem: {} } : {}),
  });
  const find = (parent: string, names: string[]) => {
    let item: Item | undefined;
    for (const name of names) {
      item = [...items.values()].find((entry) => entry.parent === parent && entry.name === name);
      if (!item) return;
      parent = item.id;
    }
    return item;
  };
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.sync(() => {
      requests.push(request);
      const url = new URL(request.url);
      const route = decodeURIComponent(url.pathname).replace("/v1.0/drives/drive/items/", "");
      const response = (status: number, value: unknown = {}) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(status === 204 ? null : encodeJson(value), {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      if (request.method === "POST") {
        const body =
          request.body._tag === "Uint8Array"
            ? decodeFolder(new TextDecoder().decode(request.body.body))
            : { name: "invalid" };
        beforeFolderCreate(body.name);
        const [anchor, rawPath = ""] = route
          .replace(/\/?children$/u, "")
          .replace(/:$/u, "")
          .split(":/");
        const parentPath = rawPath.split("/").filter(Boolean);
        const resolved = parentPath.length ? find(anchor!, parentPath) : undefined;
        if (parentPath.length && !resolved?.folder) return response(404);
        const parent = resolved?.id ?? anchor!.replace(/\/$/u, "");
        if (find(parent, [body.name])) return response(409);
        const item: Item = {
          id: `item-${nextItemId++}`,
          parent,
          name: body.name,
          folder: true,
          text: "",
          version: 1,
        };
        items.set(item.id, item);
        return response(201, metadata(item));
      }
      const [parent, raw = ""] = route.split(":/");
      const path = raw.split("/").filter(Boolean);
      if (request.method === "PUT") beforeWrite();
      const target = find(parent!, path);
      const stale =
        request.headers["if-match"] !== undefined &&
        request.headers["if-match"] !== (target && etag(target));
      if (request.method === "GET" && route.endsWith(":/children"))
        return response(200, {
          value: [...items.values()].filter((item) => item.parent === target?.id).map(metadata),
        });
      if (request.method === "GET") return target ? response(200, metadata(target)) : response(404);
      if (request.method === "DELETE") {
        if (!target) return response(404);
        if (refusedDelete?.test(target.name)) return response(423);
        if (stale) return response(412);
        items.delete(target.id);
        return response(204);
      }
      if (request.method === "PUT") {
        const folder = path.length === 1 ? undefined : find(parent!, path.slice(0, -1));
        if (path.length > 1 && (!folder || !folder.folder)) return response(404);
        if (target && url.searchParams.get("@microsoft.graph.conflictBehavior") === "fail")
          return response(409);
        if (target && stale) return response(412);
        if (!target && request.headers["if-match"] !== undefined) return response(404);
        const item = target ?? {
          id: `item-${nextItemId++}`,
          parent: folder?.id ?? parent!,
          name: path.at(-1)!,
          folder: false,
          text: "",
          version: 0,
        };
        item.text =
          request.body._tag === "Uint8Array"
            ? new TextDecoder().decode(request.body.body)
            : "invalid";
        item.version++;
        items.set(item.id, item);
        return hideSuccessfulWrite ? response(503) : response(target ? 200 : 201, metadata(item));
      }
      return response(400);
    });
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      downloads.push(request);
      const item = items.get(new URL(request.url).pathname.split("/").at(-1)!);
      const text = item?.text ?? "";
      afterDownload();
      return HttpClientResponse.fromWeb(request, new Response(text, { status: item ? 200 : 404 }));
    }),
  );
  const run = (
    command:
      | Extract<
          TeamStorageCommand,
          { action: "publish" | "read-file" | "update-file" | "delete-file" }
        >
      | TeamDailyWriteCommand
      | TeamSkillFilesCommand,
    canWrite = true,
    actorId = actor,
  ) =>
    executeDocument({
      command,
      storage: {
        tenantId: "tenant",
        siteId: "example.sharepoint.com,site,web",
        driveId: "drive",
        folderId: "team-root",
      },
      actorId,
      canWrite,
      canManage: false,
      send,
      sendReads: (urls) => Effect.forEach(urls, (url) => send(HttpClientRequest.get(url))),
      verifyCurrent: Effect.suspend(() =>
        allowed
          ? Effect.void
          : Effect.fail(new TeamsError({ code: "forbidden", message: "Membership revoked" })),
      ),
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  const execute = (...input: Parameters<typeof run>) =>
    run(...input).pipe(Effect.map((result) => result.document));
  return {
    execute,
    run,
    items,
    requests,
    downloads,
    setAllowed: (next: boolean) => {
      allowed = next;
    },
    setHost: (next: string) => {
      downloadHost = next;
    },
    afterDownload: (hook: () => void) => {
      afterDownload = hook;
    },
    beforeWrite: (hook: () => void) => {
      beforeWrite = hook;
    },
    beforeFolderCreate: (hook: (name: string) => void) => {
      beforeFolderCreate = hook;
    },
    refuseDelete: (names: RegExp | null) => {
      refusedDelete = names;
    },
    hideWrite: (next: boolean) => {
      hideSuccessfulWrite = next;
    },
  };
}

describe("private team document transport", () => {
  it.effect("reserves a new daily file empty before sending version-checked memory", () =>
    Effect.gen(function* () {
      const f = fixture();
      const command: TeamDailyWriteCommand = {
        action: "daily-write",
        teamId,
        path: teamDailyPath(actor, "2026-10-10", device),
        text: "# Private work summary",
        etag: null,
        guard: Effect.void,
      };
      const result = yield* f.execute(command);
      expect(result?.text).toBe(command.text);
      const writes = f.requests.filter((request) => request.method === "PUT");
      expect(writes).toHaveLength(2);
      expect(writes[0]?.body).toMatchObject({ _tag: "Uint8Array", body: new Uint8Array() });
      expect(writes[0]?.headers["if-match"]).toBeUndefined();
      expect(writes[1]?.headers["if-match"]).toBeDefined();
    }),
  );
  it.effect("sends no memory if sharing stops after reserving the daily file", () =>
    Effect.gen(function* () {
      const f = fixture();
      let guards = 0;
      const result = yield* Effect.flip(
        f.execute({
          action: "daily-write",
          teamId,
          path: teamDailyPath(actor, "2026-10-10", device),
          text: "# Work no longer shared",
          etag: null,
          guard: Effect.suspend(() =>
            ++guards === 1
              ? Effect.void
              : Effect.fail(new TeamsError({ code: "forbidden", message: "Sharing stopped" })),
          ),
        }),
      );
      expect(result.code).toBe("forbidden");
      const writes = f.requests.filter((request) => request.method === "PUT");
      expect(writes).toHaveLength(1);
      expect(writes[0]?.body).toMatchObject({ _tag: "Uint8Array", body: new Uint8Array() });
      expect([...f.items.values()].filter((item) => !item.folder).map((item) => item.text)).toEqual(
        [""],
      );
    }),
  );
  it.effect("publishes separate actor/device records and retries without overwriting", () =>
    Effect.gen(function* () {
      const f = fixture();
      const first = yield* f.execute(publish);
      expect(first?.path).toBe(`SOPs/${actor}/${device}/${record}.md`);
      expect(yield* f.execute(publish)).toEqual(first);
      const other = yield* f.execute(publish, true, "b".repeat(43));
      expect(other?.path).not.toBe(first?.path);
      expect([...f.items.values()].filter((item) => !item.folder)).toHaveLength(2);
      expect((yield* Effect.flip(f.execute({ ...publish, text: "different" }))).code).toBe(
        "conflict",
      );
      expect(f.downloads.every((request) => !request.headers.authorization)).toBe(true);
    }),
  );
  it.effect("recovers an upload after the successful response was lost", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.hideWrite(true);
      expect((yield* Effect.flip(f.execute(publish))).code).toBe("unavailable");
      f.hideWrite(false);
      const recovered = yield* f.execute(publish);
      expect(recovered?.text).toContain(publish.text);
      expect([...f.items.values()].filter((item) => !item.folder)).toHaveLength(1);
    }),
  );
  it.effect.each([false, true])(
    "recovers a change-marker write whose response was lost (previous confirmed version: %s)",
    (previouslyConfirmed) =>
      Effect.gen(function* () {
        const f = fixture();
        const initial: TeamDailyWriteCommand = {
          action: "daily-write",
          teamId,
          path: `Daily/${actor}/${device}.changes.json`,
          text: '{"version":1,"months":{"2026-10":"2026-10-10T12:00:00.000Z"}}',
          etag: null,
          guard: Effect.void,
          replaceChanged: true,
        };
        const command: TeamDailyWriteCommand = previouslyConfirmed
          ? {
              ...initial,
              etag: (yield* f.execute(initial))!.etag,
              text: '{"version":1,"months":{"2026-10":"2026-10-10T13:00:00.000Z"}}',
            }
          : initial;
        f.hideWrite(true);
        expect((yield* Effect.flip(f.execute(command))).code).toBe("unavailable");
        f.hideWrite(false);
        const recovered = (yield* f.execute(command))!;
        expect(recovered.text).toBe(command.text);
        expect(recovered.etag).not.toBe(command.etag);
        expect([...f.items.values()].filter((item) => !item.folder)).toHaveLength(1);
      }),
  );
  it.effect("rejects stale updates and deletion while preserving the newer content", () =>
    Effect.gen(function* () {
      const f = fixture();
      const first = (yield* f.execute(publish))!;
      const next = (yield* f.execute({
        action: "update-file",
        teamId,
        path: first.path,
        etag: first.etag,
        text: "New SOP",
      }))!;
      expect(
        (yield* Effect.flip(
          f.execute({
            action: "update-file",
            teamId,
            path: first.path,
            etag: first.etag,
            text: "Stale SOP",
          }),
        )).code,
      ).toBe("conflict");
      expect(
        (yield* Effect.flip(
          f.execute({ action: "delete-file", teamId, path: first.path, etag: first.etag }),
        )).code,
      ).toBe("conflict");
      expect(yield* f.execute({ action: "read-file", teamId, path: first.path })).toEqual(next);
      expect(
        yield* f.execute({ action: "delete-file", teamId, path: next.path, etag: next.etag }),
      ).toBeNull();
    }),
  );
  it.effect("blocks reader writes, traversal, and another author's deletion", () =>
    Effect.gen(function* () {
      const f = fixture();
      expect((yield* Effect.flip(f.execute(publish, false))).code).toBe("forbidden");
      expect(
        (yield* Effect.flip(
          f.execute({ action: "read-file", teamId, path: "../other-team/secret.md" }),
        )).code,
      ).toBe("invalid_request");
      expect(f.requests).toHaveLength(0);
      const note = (yield* f.execute({ ...publish, kind: "memory" }))!;
      const edited = yield* f.execute({
        action: "update-file",
        teamId,
        path: note.path,
        etag: note.etag,
        text: "Corrected work summary",
      });
      expect(edited?.text).toBe("Corrected work summary");
      expect(
        (yield* Effect.flip(
          f.execute(
            { action: "delete-file", teamId, path: note.path, etag: note.etag },
            true,
            "b".repeat(43),
          ),
        )).code,
      ).toBe("forbidden");
    }),
  );
  it.effect("discards a download after membership revocation or folder movement", () =>
    Effect.gen(function* () {
      for (const change of ["revoked", "moved"] as const) {
        const f = fixture();
        const note = (yield* f.execute(publish))!;
        f.afterDownload(() => {
          if (change === "revoked") f.setAllowed(false);
          else [...f.items.values()].find((item) => item.name === device)!.parent = "other-team";
        });
        const failure = yield* Effect.flip(
          f.execute({ action: "read-file", teamId, path: note.path }),
        );
        expect(["forbidden", "not_found"]).toContain(failure.code);
      }
    }),
  );
  it.effect("anchors writes at the team root if the parent moves just before upload", () =>
    Effect.gen(function* () {
      const f = fixture();
      const note = (yield* f.execute(publish))!;
      f.beforeWrite(() => {
        [...f.items.values()].find((item) => item.name === device)!.parent = "other-team";
      });
      expect(
        (yield* Effect.flip(
          f.execute({
            action: "update-file",
            teamId,
            path: note.path,
            etag: note.etag,
            text: "leaked",
          }),
        )).code,
      ).toBe("unavailable");
      expect([...f.items.values()].find((item) => !item.folder)?.text).toBe(note.text);
    }),
  );
  it.effect("cannot create a device folder when its actor folder moves outside the team", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.beforeFolderCreate((name) => {
        if (name === device)
          [...f.items.values()].find((item) => item.name === actor)!.parent = "other-team";
      });
      expect((yield* Effect.flip(f.execute(publish))).code).toBe("not_found");
      expect([...f.items.values()].some((item) => item.name === device)).toBe(false);
      expect([...f.items.values()].some((item) => !item.folder)).toBe(false);
    }),
  );
  it.effect("rejects shortcuts and untrusted download hosts without requesting them", () =>
    Effect.gen(function* () {
      const f = fixture();
      const note = (yield* f.execute(publish))!;
      f.setHost("attacker.example");
      expect(
        (yield* Effect.flip(f.execute({ action: "read-file", teamId, path: note.path }))).code,
      ).toBe("unavailable");
      expect(f.downloads).toHaveLength(0);
      [...f.items.values()].find((item) => item.name === "SOPs")!.remote = true;
      expect(
        (yield* Effect.flip(f.execute({ action: "read-file", teamId, path: note.path }))).code,
      ).toBe("unavailable");
      expect(f.downloads).toHaveLength(0);
    }),
  );

  it.effect("keeps a skill's files beside its document, saved only by its author", () =>
    Effect.gen(function* () {
      const f = fixture();
      const skill = { ...publish, kind: "skill" as const, description: "Look up a rate." };
      const path = `Skills/${actor}/${device}/${skill.recordId}.md`;
      const files = { teamId, path };
      const [first, second] = ["1".repeat(64), "2".repeat(64)];
      const save = (digest: string, text: string) =>
        f.run({ action: "files-write", ...files, digest, bytes: new TextEncoder().encode(text) });
      const open = (digest: string) =>
        f
          .run({ action: "files-read", ...files, digest })
          .pipe(Effect.map(({ skillFiles }) => new TextDecoder().decode(skillFiles)));
      const names = () =>
        [...f.items.values()].filter((item) => !item.folder).map((item) => item.name);

      // Its files are there before the document that names them.
      yield* save(first, "one");
      const document = yield* f.execute(skill);
      yield* save(second, "two");
      // A retry after a lost answer finds its own upload.
      yield* save(second, "two");
      expect(yield* open(first)).toBe("one");
      yield* f.run({ action: "files-tidy", ...files, digest: second });
      expect(names().toSorted()).toEqual([
        `${skill.recordId}-${second}.json`,
        `${skill.recordId}.md`,
      ]);
      expect((yield* Effect.flip(open(first))).code).toBe("not_found");
      expect(yield* open(second)).toBe("two");

      const code = (command: Parameters<typeof f.run>[0], canWrite?: boolean, as?: string) =>
        Effect.flip(f.run(command, canWrite, as)).pipe(Effect.map((error) => error.code));
      const write = {
        action: "files-write",
        ...files,
        digest: first,
        bytes: new Uint8Array(),
      } as const;
      expect(yield* code(write, false)).toBe("forbidden");
      expect(yield* code(write, true, "b".repeat(43))).toBe("invalid_request");
      expect(yield* code({ ...write, digest: "../other" })).toBe("invalid_request");
      expect(yield* code({ ...write, path: path.replace("Skills/", "Memory/") })).toBe(
        "invalid_request",
      );
      expect(yield* code({ ...write, bytes: new Uint8Array(3 * 1024 * 1024 + 1) })).toBe(
        "invalid_request",
      );

      const remove = { action: "delete-file", teamId, path, etag: document!.etag } as const;
      // A document that stays keeps its files.
      f.refuseDelete(/\.md$/u);
      expect(yield* code(remove)).toBe("unavailable");
      expect(names()).toHaveLength(2);
      // Files that stay are reported, and removed by deleting again.
      f.refuseDelete(/\.json$/u);
      expect(yield* code(remove)).toBe("unavailable");
      expect(names()).toEqual([`${skill.recordId}-${second}.json`]);
      f.refuseDelete(null);
      yield* f.execute(remove);
      expect(names()).toEqual([]);
    }),
  );
});
