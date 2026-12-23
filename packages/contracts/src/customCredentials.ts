import * as Schema from "effect/Schema";
import { ThreadId, TurnItemId } from "./baseSchemas.ts";

const name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const id = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u));
const header = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9-]{0,62}$/u));
const identity = { id, revision: id };
export const CustomCredential = Schema.Struct({
  ...identity,
  name,
  // Keep restrictions on existing API-only records through rename, rotation and revocation.
  description: Schema.optionalKey(Schema.String),
  destination: Schema.optionalKey(Schema.String),
  header: Schema.optionalKey(header),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type CustomCredential = typeof CustomCredential.Type;

const value = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65536));
export const ManageCredentialsInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("create"), name, value }),
  Schema.Struct({
    action: Schema.Literal("edit"),
    ...identity,
    name,
    value: Schema.optionalKey(value),
  }),
  Schema.Struct({ action: Schema.Literals(["delete", "revoke"]), ...identity }),
]);
export type ManageCredentialsInput = typeof ManageCredentialsInput.Type;

export const ReviewCredentialInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  action: Schema.Literals(["preview", "deny", "once", "session", "thread"]),
});
export type ReviewCredentialInput = typeof ReviewCredentialInput.Type;
export const CredentialPreview = Schema.Struct({
  url: Schema.String,
  body: Schema.optionalKey(Schema.String),
});
export type CredentialPreview = typeof CredentialPreview.Type;
export class CredentialError extends Schema.TaggedError<CredentialError>()("CredentialError", {
  message: Schema.String,
}) {}

export const CredentialRequest = Schema.Struct({
  name,
  method: Schema.Literals(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
  header,
  url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16384))),
});
export type CredentialRequest = typeof CredentialRequest.Type;
export const CredentialResponse = Schema.Struct({ status: Schema.Number, body: Schema.String });
export type CredentialResponse = typeof CredentialResponse.Type;
export const CredentialUse = Schema.Struct({
  method: CredentialRequest.fields.method,
  scope: Schema.String,
  header: Schema.String,
});
