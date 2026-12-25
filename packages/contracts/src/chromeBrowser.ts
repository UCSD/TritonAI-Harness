import * as Schema from "effect/Schema";
import { PortSchema, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DesktopChromeBrowserStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  running: Schema.Boolean,
  connected: Schema.Boolean,
  browser: Schema.NullOr(Schema.String),
  profile: Schema.NullOr(Schema.String),
  port: Schema.NullOr(PortSchema),
  extensionAvailable: Schema.Boolean,
  extensionPath: Schema.NullOr(Schema.String),
  distribution: Schema.Literals(["store", "unpacked"]),
  storeUrl: Schema.NullOr(Schema.String),
  pairingMode: Schema.NullOr(Schema.Literals(["automatic", "manual"])),
  nativeHostRegistered: Schema.Boolean,
  nativeHostError: Schema.NullOr(Schema.String),
  /** Another running Harness app has the shared Chrome connection. */
  nativeHostHeldByOtherApp: Schema.optional(Schema.Boolean),
  activeSessionCount: Schema.Int,
  cleanupPending: Schema.optional(Schema.Boolean),
  pendingAccessCount: Schema.Int,
  error: Schema.NullOr(Schema.String),
});
export type DesktopChromeBrowserState = typeof DesktopChromeBrowserStateSchema.Type;

export const DesktopChromeBrowserPairingDetailsSchema = Schema.Struct({
  port: PortSchema,
  token: TrimmedNonEmptyString,
  extensionPath: Schema.NullOr(Schema.String),
});
export type DesktopChromeBrowserPairingDetails =
  typeof DesktopChromeBrowserPairingDetailsSchema.Type;

export const DesktopChromeBrowserTestResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  connected: Schema.Boolean,
  browser: Schema.NullOr(Schema.String),
  tabCount: Schema.NullOr(Schema.Int),
  message: Schema.String,
});
export type DesktopChromeBrowserTestResult = typeof DesktopChromeBrowserTestResultSchema.Type;

export class ChromeBrowserToolError extends Schema.TaggedError<ChromeBrowserToolError>()(
  "ChromeBrowserToolError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export const ChromeBrowserScreenshotMetadataSchema = Schema.Struct({
  mimeType: Schema.Literals(["image/png", "image/jpeg"]),
  width: Schema.Number,
  height: Schema.Number,
  data: Schema.String,
});

export const ChromeBrowserScreenshotResultSchema = Schema.Struct({
  tabId: Schema.Number,
  url: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  viewport: Schema.optional(Schema.Unknown),
  page: Schema.optional(Schema.Unknown),
  screenshot: ChromeBrowserScreenshotMetadataSchema,
});
export type ChromeBrowserScreenshotResult = typeof ChromeBrowserScreenshotResultSchema.Type;

// Desktop-only IPC. Browser tools have no permission-management operation.
const ChromeOrigin = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.origin === value
    );
  }),
);
const ChromeCapability = Schema.Literals(["ordinary", "debug"]);
const ChromeDecision = Schema.Literals(["ask", "allow", "block"]);
const ChromeAccessId = Schema.String.check(Schema.isUUID());
const ChromeGrantFields = {
  origin: ChromeOrigin,
  capability: ChromeCapability,
  sessionId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,160}$/u)),
};
export const ChromeAccessSnapshotSchema = Schema.Struct({
  pending: Schema.Array(
    Schema.Struct({
      ...ChromeGrantFields,
      requestId: ChromeAccessId,
      canRemember: Schema.optional(Schema.Boolean),
      taskName: Schema.String.check(Schema.isMaxLength(80)),
    }),
  ).check(Schema.isMaxLength(100)),
  once: Schema.Array(Schema.Struct(ChromeGrantFields)).check(Schema.isMaxLength(1000)),
  sites: Schema.Array(
    Schema.Struct({
      origin: ChromeOrigin,
      ordinary: ChromeDecision,
      debug: ChromeDecision,
    }),
  ).check(Schema.isMaxLength(500)),
  allowAll: Schema.Boolean,
  warning: Schema.String.check(Schema.isMaxLength(1024)),
});
export const DesktopChromeAccessStateSchema = Schema.Struct({
  ...ChromeAccessSnapshotSchema.fields,
  connectionId: ChromeAccessId,
});
export type DesktopChromeAccessState = typeof DesktopChromeAccessStateSchema.Type;

export const DesktopChromeAccessChangeSchema = Schema.Union([
  Schema.Struct({
    connectionId: ChromeAccessId,
    action: Schema.Literal("decide"),
    requestId: ChromeAccessId,
    decision: Schema.Literals(["once", "always", "deny", "block"]),
  }),
  Schema.Struct({
    connectionId: ChromeAccessId,
    action: Schema.Literal("revoke"),
    origin: ChromeOrigin,
    capability: ChromeCapability,
  }),
  Schema.Struct({
    connectionId: ChromeAccessId,
    action: Schema.Literal("forget"),
    origin: ChromeOrigin,
  }),
  Schema.Struct({
    connectionId: ChromeAccessId,
    action: Schema.Literal("allowAll"),
    enabled: Schema.Boolean,
  }),
]);
export type DesktopChromeAccessChange = typeof DesktopChromeAccessChangeSchema.Type;
