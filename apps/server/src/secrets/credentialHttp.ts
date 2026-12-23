import * as NodeNet from "node:net";

import { CredentialError, type CredentialRequest, type CustomCredential } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http";

import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";

const guard = McpWebhookTransport.make([]);
const invalid = (message: string) => new CredentialError({ message });

// Restrict paths to literal segments. Proxies disagree about encoded separators and dot segments.
function safePath(path: string) {
  return (
    /^\/[A-Za-z0-9._~/-]*$/u.test(path) &&
    !path.includes("//") &&
    !path.split("/").some((part) => part === "." || part === "..")
  );
}

// The send-time guard resolves names. This refuses the literal private hosts it would always block.
function privateHost(hostname: string) {
  const host = hostname
    .replace(/^\[(.*)\]$/u, "$1")
    .replace(/\.+$/u, "")
    .toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    (NodeNet.isIP(host) !== 0 && !McpWebhookTransport.isGloballyRoutable(host))
  );
}

export function credentialDestination(text: string, header: string) {
  const parsed = URL.parse(text);
  const rawPath = /^https:\/\/[^/?#\\]+(\/[^?#]*)?$/iu.exec(text);
  if (
    !parsed ||
    privateHost(parsed.hostname) ||
    !rawPath ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    !/^[\x21-\x7e]+$/u.test(text) ||
    text.includes("@") ||
    !safePath(rawPath[1] ?? "/") ||
    !safePath(parsed.pathname) ||
    !/^(?:Authorization|X-(?!HTTP-Method|Method-Override|Forwarded|Original|Rewrite|Host|Real-IP)[a-z0-9-]+|Api-Key)$/iu.test(
      header,
    )
  )
    return undefined;
  return parsed.href;
}

export function credentialTarget(credential: CustomCredential, input: CredentialRequest) {
  // Validate the original spelling before URL parsing can normalize a dangerous path.
  const raw = input.url.split("?")[0]!;
  const destination = credentialDestination(raw, input.header);
  if (!destination || !/^[\x21-\x7e]+$/u.test(input.url) || /[#\\]/u.test(input.url))
    return undefined;
  const target = new URL(input.url);
  if (target.origin + target.pathname !== destination) return undefined;
  if (credential.destination !== undefined || credential.header !== undefined) {
    if (
      !credential.destination ||
      !credential.header ||
      credential.header.toLowerCase() !== input.header.toLowerCase() ||
      !credentialDestination(credential.destination, credential.header)
    )
      return undefined;
    const base = new URL(credential.destination);
    const directory = base.pathname.replace(/\/$/u, "");
    if (
      target.origin !== base.origin ||
      (target.pathname !== directory && !target.pathname.startsWith(directory + "/"))
    )
      return undefined;
  }
  if (input.body !== undefined) {
    if (input.method === "GET" || input.method === "HEAD") return undefined;
    try {
      JSON.parse(input.body);
    } catch {
      return undefined;
    }
  }
  return target;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
// A line break inside wrapped base64 arrives from JSON as these escapes.
const CONTROLS: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
const character = (digits: string, radix: number) => {
  const code = Number.parseInt(digits, radix);
  return code <= 0x10ffff ? String.fromCodePoint(code) : "";
};
// Undo the escapes a server may apply when it echoes a header: JSON, HTML and percent-encoding.
function unescapeEcho(text: string) {
  return text
    .replace(
      /\\(?:u([0-9a-f]{4})|x([0-9a-f]{2})|(.))/gisu,
      (_, wide: string | undefined, byte: string | undefined, plain: string) =>
        wide !== undefined || byte !== undefined
          ? character((wide ?? byte)!, 16)
          : (CONTROLS[plain] ?? plain),
    )
    .replace(
      /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));?/giu,
      (_, decimal: string | undefined, hex: string | undefined, name: string | undefined) =>
        decimal !== undefined
          ? character(decimal, 10)
          : hex !== undefined
            ? character(hex, 16)
            : ENTITIES[name!.toLowerCase()]!,
    )
    .replace(/%([0-9a-f]{2})/giu, (_, hex: string) => character(hex, 16));
}

// Base64 of a value inside a longer string depends on where it starts. For each of the three
// alignments, keep the characters that the bytes around the value cannot change.
function base64Within(value: string) {
  return [0, 1, 2].flatMap((offset) => {
    const bytes = Buffer.concat([Buffer.alloc(offset), Buffer.from(value)]);
    const encoded = bytes.toString("base64").replace(/=+$/u, "");
    const inner = encoded.slice([0, 2, 3][offset], bytes.length % 3 === 0 ? undefined : -1);
    return [inner, inner.replaceAll("+", "-").replaceAll("/", "_")];
  });
}

// Fail closed on reflection instead of forwarding a partially redacted error or body.
export function reflectsCredential(text: string, secret: string) {
  const exact = base64Within(secret);
  // Case does not survive every echo, and hex has two spellings.
  const folded = [secret.toLowerCase(), Buffer.from(secret).toString("hex")];
  // Twice, for an escaped value inside another escaped document.
  const once = unescapeEcho(text);
  return [text, once, unescapeEcho(once)]
    .flatMap((form) => [form, form.replace(/\s+/gu, "")])
    .some(
      (form) =>
        exact.some((candidate) => form.includes(candidate)) ||
        folded.some((candidate) => form.toLowerCase().includes(candidate)),
    );
}

export const executeCredentialRequest = Effect.fn("Credentials.send")(
  function* (
    target: URL,
    input: CredentialRequest,
    header: string,
    secret: string,
    check: Effect.Effect<void, CredentialError>,
  ) {
    const client = yield* HttpClient.HttpClient;
    yield* guard.check(target);
    const auth = header.toLowerCase() === "authorization" ? "Bearer " + secret : secret;
    const request = HttpClientRequest.make(input.method)(target, {
      headers: { accept: "application/json, text/plain", [header]: auth },
    });
    yield* check;
    const response = yield* client.execute(
      input.body === undefined
        ? request
        : HttpClientRequest.bodyText(request, input.body, "application/json"),
    );
    if (response.status >= 300 && response.status < 400)
      return yield* invalid("Redirects are not allowed.");
    const body = yield* response.text;
    if (reflectsCredential(body, secret))
      return yield* invalid("The response contained credential material and was withheld.");
    return { status: response.status, body };
  },
  (effect) =>
    effect.pipe(
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(128)),
      Effect.timeout("25 seconds"),
      Effect.mapError((error) =>
        error._tag === "CredentialError"
          ? error
          : invalid(
              "The API request failed. Check the public HTTPS destination, response size and connection.",
            ),
      ),
    ),
);

export const sendCredentialRequest = (...args: Parameters<typeof executeCredentialRequest>) =>
  executeCredentialRequest(...args).pipe(Effect.provide(guard.layerClient));
