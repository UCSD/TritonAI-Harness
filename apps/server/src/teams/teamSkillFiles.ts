// @effect-diagnostics nodeBuiltinImport:off - Synchronous SHA-256 fingerprints use Node crypto.
/**
 * A team skill's scripts and other files. They travel as one bundle beside the skill's document,
 * which names it by fingerprint, so instructions never meet files from another version. See
 * docs/internals/team-memory.md.
 */
import { hasHiddenTeamText, type TeamSkillFile, TeamsError } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  CREDENTIAL_ASSIGNMENT,
  isPlaceholderCredential,
  isSensitiveSkillFileName,
  LEAK_PATTERNS,
} from "../provider/tritonAiCommons.ts";

export const MAX_SKILL_FILES = 200;
export const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
/** The bundle's own size: base64 is a third larger, plus its paths. */
export const MAX_SKILL_BUNDLE_BYTES = 3 * 1024 * 1024;
/** Script text and changes one answer carries to a client. */
const MAX_SHOWN_CHARS = 200_000;

export interface SkillFile {
  /** Relative to the skill's folder, with forward slashes. */
  readonly path: string;
  readonly data: Uint8Array;
  /** Only scripts keep it once shared: a document that could be run would need nobody's OK. */
  readonly executable: boolean;
}

const Bundle = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    files: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        executable: Schema.optionalKey(Schema.Boolean),
        data: Schema.String,
      }),
    ).check(Schema.isMaxLength(MAX_SKILL_FILES)),
  }),
);
const decodeBundle = Schema.decodeUnknownEffect(Bundle);
const encodeBundle = Schema.encodeSync(Bundle);

export const fingerprint = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
const invalid = (message: string) => new TeamsError({ code: "invalid_request", message });

/** Formats that hold no code, so an edit to one needs nobody's OK. Everything else is a script. */
const TEXT_DOCUMENTS = new Set(["md", "markdown", "txt", "csv", "tsv"]);
/** Includes only the Office formats that can't carry macros. */
const OTHER_DOCUMENTS = new Set(
  "pdf png jpg jpeg gif webp docx xlsx pptx dotx xltx potx".split(" "),
);
const PLAIN_NAMES = /^(?:license|licence|notice|readme|changelog|copying)$/u;
/** Text files that decide what gets installed or built. */
const INSTALL_LISTS = /(?:requirements|constraints|cmakelists)[^]*\.txt$/u;
const extensionOf = (path: string) => /\.([^./]+)$/u.exec(path)?.[1]?.toLowerCase() ?? "";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** The file's text without a leading byte order mark, or null for a file that isn't text. */
const textOf = (file: SkillFile) => {
  if (OTHER_DOCUMENTS.has(extensionOf(file.path)) || file.data.includes(0)) return null;
  try {
    return decoder.decode(file.data).replace(/^\uFEFF/u, "");
  } catch {
    return null;
  }
};
export const isScript = (file: Pick<SkillFile, "path" | "data">) => {
  const path = file.path.toLowerCase();
  const extension = extensionOf(path);
  const document =
    TEXT_DOCUMENTS.has(extension) ||
    OTHER_DOCUMENTS.has(extension) ||
    PLAIN_NAMES.test(path.split("/").at(-1)!);
  // "#!" makes any file runnable, whatever it is called.
  return !document || INSTALL_LISTS.test(path) || (file.data[0] === 0x23 && file.data[1] === 0x21);
};

const RESERVED_NAMES = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu;
/** Whether every system can create this path, and only below the skill's folder. */
const isSafePath = (path: string) =>
  path.length <= 240 &&
  !hasHiddenTeamText(path) &&
  path.split("/").length <= 8 &&
  path
    .split("/")
    .every(
      (name) =>
        /^[^\\:*?"<>|\n\r\t]+$/u.test(name) &&
        !/^\.|[. ]$/u.test(name) &&
        !RESERVED_NAMES.test(name),
    );

/** Formats where an unquoted value is the value itself; in code it is a variable or a call. */
const BARE_VALUES =
  /\.(?:md|markdown|txt|ya?ml|ini|cfg|conf|env|properties|sh|bash|zsh|bat|cmd)$/iu;
/** Settings that say where a credential is rather than hold one. */
const CREDENTIAL_POINTERS = /[_-](?:file|path|url|uri|endpoint|name|id|env|type)["']?\s*[:=]/iu;
const holdsCredential = (name: string, text: string) =>
  LEAK_PATTERNS.some((pattern) => pattern.test(text)) ||
  /\b(?:sk-(?:ant|proj)-|AIza)[A-Za-z0-9_-]{16,}/u.test(text) ||
  [...text.matchAll(CREDENTIAL_ASSIGNMENT)].some((found) => {
    const [match] = found;
    const value = match.slice(match.search(/[:=]/u) + 1).trim();
    if (/^["']?https?:/iu.test(value) || isPlaceholderCredential(value)) return false;
    if (/^(["'])[^\s"']+\1$/u.test(value)) return true;
    return (
      BARE_VALUES.test(name) &&
      !CREDENTIAL_POINTERS.test(match) &&
      /\d/u.test(value) &&
      /[a-z]/iu.test(value) &&
      // `get_token_2()`, `tokens_v2[0]` and `config.token2` are code in an example.
      !/[([]/u.test(text[found.index + match.length] ?? "") &&
      !/^[a-z_]\w*(?:\.[a-z_]\w*)+$/iu.test(value)
    );
  });
/** Why instructions shouldn't be shared, or null. */
export const credentialProblem = (name: string, text: string) =>
  holdsCredential(name, text)
    ? `${name} looks like it holds a password or key. Take it out to share this skill.`
    : null;

/** Why a skill's files can't be used by a team, or null. Senders and receivers check the same. */
export const skillFilesProblem = (files: readonly SkillFile[]): string | null => {
  if (files.length > MAX_SKILL_FILES)
    return `Its folder has more than ${MAX_SKILL_FILES} files, the most a shared skill can have.`;
  if (files.reduce((total, file) => total + file.data.byteLength, 0) > MAX_SKILL_FILE_BYTES)
    return "Its files total more than 2 MB, the most a shared skill can have.";
  const taken = new Set<string>();
  for (const file of files) {
    if (!isSafePath(file.path))
      return `“${file.path.replace(/[\p{Cc}\p{Cf}]/gu, "")}” has a name that doesn’t work on every computer. Rename it.`;
    // Two names that differ only by case are one file on macOS and Windows.
    const key = file.path.toLowerCase();
    const folders = key.split("/").slice(0, -1);
    if (
      taken.has(`file:${key}`) ||
      taken.has(`folder:${key}`) ||
      folders.some((_, index) => taken.has(`file:${folders.slice(0, index + 1).join("/")}`))
    )
      return `“${file.path}” has the same name as another of its files.`;
    taken.add(`file:${key}`);
    for (let index = 0; index < folders.length; index++)
      taken.add(`folder:${folders.slice(0, index + 1).join("/")}`);
    const text = textOf(file);
    if (text !== null && hasHiddenTeamText(text))
      return `${file.path} contains hidden or control characters. Remove them to share it.`;
  }
  return null;
};
/** Why the user's own files shouldn't be shared at all, or null. */
export const secretFileProblem = (files: readonly SkillFile[]): string | null => {
  for (const file of files) {
    const problem = isSensitiveSkillFileName(file.path.split("/").at(-1)!)
      ? `${file.path} looks like it holds a password or key. Move it out of the skill’s folder to share this skill.`
      : credentialProblem(file.path, textOf(file) ?? "");
    if (problem) return problem;
  }
  return null;
};

/** One file holding all of them. The same files always give the same bytes and fingerprint. */
export const packSkillFiles = (files: readonly SkillFile[]) => {
  const bytes = new TextEncoder().encode(
    encodeBundle({
      version: 1,
      files: files
        .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .map((file) => ({
          path: file.path,
          ...(file.executable && isScript(file) ? { executable: true } : {}),
          data: Buffer.from(file.data).toString("base64"),
        })),
    }),
  );
  return {
    bytes,
    reference: {
      total: files.length,
      scripts: files.filter(isScript).length,
      digest: fingerprint(bytes),
    },
  };
};
/** Opens a bundle a document names, refusing any other bytes than the ones it named. */
export const unpackSkillFiles = Effect.fn("teamSkillFiles.unpack")(function* (
  bytes: Uint8Array,
  digest: string,
) {
  const mismatch = () =>
    invalid("This skill’s files aren’t the ones it was shared with, so Harness won’t use it.");
  if (fingerprint(bytes) !== digest) return yield* mismatch();
  const bundle = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: mismatch,
  }).pipe(Effect.flatMap(decodeBundle), Effect.mapError(mismatch));
  const files = bundle.files.map((file): SkillFile => {
    const contents = { path: file.path, data: Uint8Array.from(Buffer.from(file.data, "base64")) };
    return { ...contents, executable: file.executable === true && isScript(contents) };
  });
  if (skillFilesProblem(files) !== null)
    return yield* invalid(
      "This skill has files Harness can’t use safely. Ask its author to share it again.",
    );
  return files;
});

const sameFile = (a: SkillFile, b: SkillFile | undefined) =>
  b !== undefined && a.executable === b.executable && Buffer.from(a.data).equals(b.data);
/** Fingerprint of only the scripts, which is what a user allows; empty without any. */
export const scriptsFingerprint = (files: readonly SkillFile[]) => {
  const scripts = files.filter(isScript);
  return scripts.length === 0 ? "" : packSkillFiles(scripts).reference.digest;
};
/** Scripts in `files` that are new or different from the ones in use. */
export const changedScripts = (files: readonly SkillFile[], inUse: readonly SkillFile[]) => {
  const before = new Map(inUse.filter(isScript).map((file) => [file.path, file]));
  return files
    .filter((file) => isScript(file) && !sameFile(file, before.get(file.path)))
    .map((file) => file.path);
};

/** Files as a person reviews them, scripts first, compared with the version in use if any. */
export const describeSkillFiles = (
  files: readonly SkillFile[],
  inUse: readonly SkillFile[] | null,
  patch: (before: string, after: string) => string,
): TeamSkillFile[] => {
  const before = new Map((inUse ?? []).map((file) => [file.path, file]));
  let room = MAX_SHOWN_CHARS;
  const shown = (text: string) => {
    if (text.length > room) return false;
    room -= text.length;
    return true;
  };
  const describe = (file: SkillFile): TeamSkillFile => {
    const earlier = before.get(file.path);
    before.delete(file.path);
    const script = isScript(file);
    const change =
      inUse === null || sameFile(file, earlier) ? undefined : earlier ? "changed" : "added";
    const text = script ? textOf(file) : null;
    const earlierText = script && change === "changed" ? textOf(earlier!) : null;
    const difference =
      text !== null && earlierText !== null && earlierText !== text ? patch(earlierText, text) : "";
    return {
      path: file.path,
      size: file.data.byteLength,
      script,
      ...(change ? { change } : {}),
      ...(text !== null && shown(text) ? { text } : {}),
      ...(difference && shown(difference) ? { patch: difference } : {}),
    };
  };
  const described = files
    .toSorted((a, b) => Number(isScript(b)) - Number(isScript(a)) || (a.path < b.path ? -1 : 1))
    .map(describe);
  return [
    ...described,
    ...[...before.values()].map((file): TeamSkillFile => ({
      path: file.path,
      size: file.data.byteLength,
      script: isScript(file),
      change: "removed",
    })),
  ];
};
