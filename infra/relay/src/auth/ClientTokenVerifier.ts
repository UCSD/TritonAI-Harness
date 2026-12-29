import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export type ClientTokenAuthMode = "clerk_session_bearer" | "clerk_oauth_bearer" | "jwks_bearer";

export interface VerifiedClientToken {
  readonly sub: string;
  readonly mode: ClientTokenAuthMode;
}

export class ClientTokenVerificationFailed extends Schema.TaggedError<ClientTokenVerificationFailed>()(
  "ClientTokenVerificationFailed",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Client bearer token verification failed";
  }
}

/**
 * Verifies relay client bearer tokens (Clerk JWTs/OAuth in upstream Cloudflare deployments,
 * or standard OIDC/JWKS ES256/RS256/EdDSA JWTs such as TritonAI Accounts on DSMLP).
 */
export class ClientTokenVerifier extends Context.Service<
  ClientTokenVerifier,
  {
    readonly verifyClientBearer: (
      token: string,
    ) => Effect.Effect<VerifiedClientToken, ClientTokenVerificationFailed>;
    readonly verifyTokenExchangeSubject: (
      token: string,
    ) => Effect.Effect<VerifiedClientToken, ClientTokenVerificationFailed>;
  }
>()("t3code-relay/auth/ClientTokenVerifier") {}

export interface JwksClientTokenVerifierOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly jwksUrl?: string | undefined;
  readonly localJwks?: JSONWebKeySet | undefined;
  readonly clockToleranceSeconds?: number | undefined;
}

export const layerJwks = (options: JwksClientTokenVerifierOptions) =>
  Layer.sync(ClientTokenVerifier, () => {
    const keySet = options.localJwks
      ? createLocalJWKSet(options.localJwks)
      : (() => {
          if (!options.jwksUrl) {
            throw new Error("ClientTokenVerifier.layerJwks requires jwksUrl or localJwks");
          }
          return createRemoteJWKSet(new URL(options.jwksUrl), {
            cooldownDuration: 30_000,
            cacheMaxAge: 5 * 60_000,
          });
        })();

    const verify = Effect.fn("ClientTokenVerifier.verifyJwks")(function* (token: string) {
      yield* Effect.annotateCurrentSpan("relay.auth.token_length", token.length);
      return yield* Effect.tryPromise({
        try: async () => {
          const { payload } = await jwtVerify(token, keySet, {
            issuer: options.issuer,
            audience: options.audience,
            algorithms: ["ES256", "RS256", "EdDSA"],
            requiredClaims: ["exp", "sub"],
            clockTolerance: options.clockToleranceSeconds ?? 30,
          });
          const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
          if (sub.length === 0) {
            throw new Error("JWT subject claim is missing");
          }
          return {
            sub,
            mode: "jwks_bearer" as const,
          };
        },
        catch: (cause) => new ClientTokenVerificationFailed({ cause }),
      });
    });

    return ClientTokenVerifier.of({
      verifyClientBearer: verify,
      verifyTokenExchangeSubject: verify,
    });
  });
