import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ServerConfig } from "../config.ts";
import { packSkillFiles, type SkillFile } from "./teamSkillFiles.ts";
import * as TeamSkillStore from "./TeamSkillStore.ts";

const file = (path: string, text: string, executable = false): SkillFile => ({
  path,
  data: new TextEncoder().encode(text),
  executable,
});

it.layer(NodeServices.layer)("team skills kept on this computer", (it) => {
  it.effect("unpacks files for the agent read-only, and clears out only its own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-team-skills-" });
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig;
        const store = yield* TeamSkillStore.TeamSkillStore;
        const files = [file("run.sh", "echo hi", true), file("docs/guide.md", "Read me")];
        const { bytes, reference } = packSkillFiles(files);
        yield* store.save(bytes);
        expect(Uint8Array.from((yield* store.load(reference.digest))!)).toEqual(bytes);
        expect(yield* store.load("0".repeat(64))).toBeNull();

        const folder = yield* store.unpack(reference.digest, files);
        expect(folder).toBe(store.folder(reference.digest));
        // Agents can already read the attachments folder.
        expect(folder.startsWith(config.attachmentsDir)).toBe(true);
        const mode = (name: string) =>
          fs.stat(path.join(folder, name)).pipe(Effect.map((info) => info.mode & 0o777));
        expect(yield* fs.readFileString(path.join(folder, "docs/guide.md"))).toBe("Read me");
        expect(yield* mode("run.sh")).toBe(0o500);
        expect(yield* mode("docs/guide.md")).toBe(0o400);
        // Unpacking again, as every message does, changes nothing.
        expect(yield* store.unpack(reference.digest, files)).toBe(folder);

        // A saved copy someone altered isn't used.
        const saved = path.join(config.stateDir, "team-skills", reference.digest);
        yield* fs.writeFileString(saved, "altered");
        expect(yield* store.load(reference.digest)).toBeNull();
        yield* fs.remove(saved);
        yield* store.save(bytes);

        const other = path.join(path.dirname(folder), "not-a-skill");
        yield* fs.makeDirectory(other);
        yield* store.keepOnly(new Set([reference.digest]));
        expect(yield* fs.exists(folder)).toBe(true);
        yield* store.keepOnly(new Set());
        expect(yield* fs.exists(folder)).toBe(false);
        expect(yield* store.load(reference.digest)).toBeNull();
        expect(yield* fs.exists(other)).toBe(true);
      }).pipe(
        Effect.provide(
          TeamSkillStore.layer.pipe(Layer.provideMerge(ServerConfig.layerTest(dir, dir))),
        ),
      );
    }),
  );
});
