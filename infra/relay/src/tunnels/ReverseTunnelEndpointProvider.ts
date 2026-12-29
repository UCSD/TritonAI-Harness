import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { RelayManagedEndpointOrigin } from "@t3tools/contracts/relay";

import * as RelayConfiguration from "../Config.ts";
import {
  managedEndpointDigestInput,
  managedEndpointForReverseTunnel,
  managedEndpointTunnelName,
  REVERSE_TUNNEL_DNS_RECORD_MARKER,
  reverseTunnelHostname,
  reverseTunnelSlug,
} from "../deploymentConfig.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import {
  ManagedEndpointDeprovisioningFailed,
  ManagedEndpointOriginNotAllowed,
  ManagedEndpointProvider,
  ManagedEndpointProvisioningFailed,
  ManagedEndpointProvisioningNotConfigured,
} from "../environments/ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import type { ReverseTunnelHub } from "./ReverseTunnelHub.ts";

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/\.$/u, "")
    .replace(/^\[(.*)\]$/u, "$1");
}

function isLoopbackOrigin(origin: RelayManagedEndpointOrigin): boolean {
  const hostname = normalizeHostname(origin.localHttpHost);
  return (
    (hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost") &&
    Number.isInteger(origin.localHttpPort) &&
    origin.localHttpPort > 0 &&
    origin.localHttpPort <= 65_535
  );
}

/**
 * Managed endpoint provider for self-hosted / DSMLP deployments where environments connect
 * outbound over the relay's built-in multiplexed WebSocket reverse tunnel (`/v1/tunnels/connect`)
 * and receive path-routed URLs (`https://<relayHost>/t/<slug>/`).
 */
export const layerReverseTunnel = (hub: ReverseTunnelHub) =>
  Layer.effect(
    ManagedEndpointProvider,
    Effect.gen(function* () {
      const config = yield* RelayConfiguration.RelayConfiguration;
      const digest = yield* Digest.Digest;
      const random = yield* SecureRandom.SecureRandom;
      const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
      const tunnelLimits = yield* ManagedTunnelLimits.ManagedTunnelLimits;

      const requireNamespace = Effect.fnUntraced(function* (input: {
        readonly userId: string;
        readonly environmentId: string;
      }) {
        const namespace = config.managedEndpointNamespace?.trim();
        if (!namespace) {
          return yield* new ManagedEndpointProvisioningNotConfigured({
            ...input,
            missingSettings: ["managedEndpointNamespace"],
          });
        }
        return namespace;
      });

      const deriveSlugAndHostname = Effect.fnUntraced(function* (input: {
        readonly userId: string;
        readonly environmentId: string;
      }) {
        const namespace = yield* requireNamespace(input);
        const hashBytes = yield* digest
          .digest(
            Digest.sha256,
            new TextEncoder().encode(
              managedEndpointDigestInput(namespace, input.userId, input.environmentId),
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ManagedEndpointProvisioningFailed({
                  ...input,
                  stage: "derive-environment-hash",
                  cause,
                }),
            ),
          );
        const hash = Hex.encode(hashBytes);
        const slug = reverseTunnelSlug(namespace, hash);
        const hostname = reverseTunnelHostname(config.relayIssuer, slug);
        const tunnelName = managedEndpointTunnelName(namespace, hash);
        return { slug, hostname, tunnelName };
      });

      const extractSlugFromHostname = (hostname: string): string | null => {
        const marker = "/t/";
        const index = hostname.indexOf(marker);
        if (index === -1) return null;
        const slug = hostname.slice(index + marker.length);
        return slug.length > 0 ? slug : null;
      };

      const prepareDeprovision = Effect.fn("relay.reverse_tunnel_provider.prepare_deprovision")(
        function* (input: { readonly userId: string; readonly environmentId: string }) {
          return yield* allocations.get(input).pipe(
            Effect.mapError(
              (cause) =>
                new ManagedEndpointDeprovisioningFailed({
                  ...input,
                  stage: "load-allocation",
                  cause,
                }),
            ),
          );
        },
      );

      return ManagedEndpointProvider.of({
        provision: Effect.fn("relay.reverse_tunnel_provider.provision")(function* (input) {
          if (!isLoopbackOrigin(input.origin)) {
            return yield* new ManagedEndpointOriginNotAllowed({
              userId: input.userId,
              environmentId: input.environmentId,
              host: input.origin.localHttpHost,
              port: input.origin.localHttpPort,
            });
          }

          const { slug, hostname, tunnelName } = yield* deriveSlugAndHostname(input);

          const allocation = yield* tunnelLimits
            .withCapacity(
              input,
              allocations
                .reserve({
                  userId: input.userId,
                  environmentId: input.environmentId,
                  hostname,
                  tunnelName,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ManagedEndpointProvisioningFailed({
                        ...input,
                        stage: "reserve-allocation",
                        hostname,
                        tunnelName,
                        cause,
                      }),
                  ),
                ),
            )
            .pipe(
              Effect.catchTags({
                ManagedTunnelLimitPersistenceError: (cause) =>
                  Effect.fail(
                    new ManagedEndpointProvisioningFailed({
                      ...input,
                      stage: "check-tunnel-limit",
                      hostname,
                      tunnelName,
                      cause,
                    }),
                  ),
              }),
            );

          const effectiveSlug = extractSlugFromHostname(allocation.hostname) ?? slug;

          // Reuse existing tunnel if requested and still valid.
          if (
            input.reuseReadyTunnel === true &&
            allocation.tunnelId !== null &&
            allocation.readyAt !== null &&
            allocation.dnsRecordId === REVERSE_TUNNEL_DNS_RECORD_MARKER &&
            allocation.tunnelReleasedAt === null &&
            allocation.origin?.localHttpHost === input.origin.localHttpHost &&
            allocation.origin.localHttpPort === input.origin.localHttpPort
          ) {
            const connectorToken = hub.signConnectorToken({
              tunnelId: allocation.tunnelId,
              slug: effectiveSlug,
              userId: input.userId,
              environmentId: input.environmentId,
              generation: allocation.generation,
            });
            return {
              endpoint: managedEndpointForReverseTunnel(config.relayIssuer, allocation.hostname),
              runtime: {
                providerKind: "t3_relay" as const,
                connectorToken,
                tunnelId: allocation.tunnelId,
                tunnelName: allocation.tunnelName,
              },
            };
          }

          // Always mint a fresh tunnelId when reprovisioning (reuseReadyTunnel !== true) so
          // previously issued connector tokens are invalidated and cannot hijack the new tunnel.
          const previousTunnelId = allocation.tunnelId;
          const tunnelId = yield* random.uuidV4().pipe(
            Effect.mapError(
              (cause) =>
                new ManagedEndpointProvisioningFailed({
                  ...input,
                  stage: "ensure-tunnel",
                  hostname: allocation.hostname,
                  tunnelName: allocation.tunnelName,
                  cause,
                }),
            ),
          );

          let generation = allocation.generation;

          const afterTunnel = yield* allocations
            .recordTunnel({
              userId: input.userId,
              environmentId: input.environmentId,
              tunnelId,
              generation,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointProvisioningFailed({
                    ...input,
                    stage: "record-tunnel",
                    hostname: allocation.hostname,
                    tunnelName: allocation.tunnelName,
                    tunnelId,
                    cause,
                  }),
              ),
            );
          if (afterTunnel === null) {
            return yield* new ManagedEndpointProvisioningFailed({
              ...input,
              stage: "record-tunnel",
              reason: "claim-lost",
              hostname: allocation.hostname,
              tunnelName: allocation.tunnelName,
              tunnelId,
            });
          }
          generation = afterTunnel;

          const afterDns = yield* allocations
            .recordDns({
              userId: input.userId,
              environmentId: input.environmentId,
              dnsRecordId: REVERSE_TUNNEL_DNS_RECORD_MARKER,
              tunnelId,
              generation,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointProvisioningFailed({
                    ...input,
                    stage: "record-dns",
                    hostname: allocation.hostname,
                    tunnelName: allocation.tunnelName,
                    tunnelId,
                    cause,
                  }),
              ),
            );
          if (afterDns === null) {
            return yield* new ManagedEndpointProvisioningFailed({
              ...input,
              stage: "record-dns",
              reason: "claim-lost",
              hostname: allocation.hostname,
              tunnelName: allocation.tunnelName,
              tunnelId,
            });
          }
          generation = afterDns;

          const markedReady = yield* allocations
            .markReady({
              userId: input.userId,
              environmentId: input.environmentId,
              tunnelId,
              generation,
              origin: input.origin,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointProvisioningFailed({
                    ...input,
                    stage: "mark-allocation-ready",
                    hostname: allocation.hostname,
                    tunnelName: allocation.tunnelName,
                    tunnelId,
                    cause,
                  }),
              ),
            );
          if (!markedReady) {
            return yield* new ManagedEndpointProvisioningFailed({
              ...input,
              stage: "mark-allocation-ready",
              reason: "claim-lost",
              hostname: allocation.hostname,
              tunnelName: allocation.tunnelName,
              tunnelId,
            });
          }

          if (previousTunnelId !== null && previousTunnelId !== tunnelId) {
            hub.disconnectTunnel(previousTunnelId, "tunnel_reprovisioned");
          }

          const connectorToken = hub.signConnectorToken({
            tunnelId,
            slug: effectiveSlug,
            userId: input.userId,
            environmentId: input.environmentId,
            generation: generation + 1,
          });

          return {
            endpoint: managedEndpointForReverseTunnel(config.relayIssuer, allocation.hostname),
            runtime: {
              providerKind: "t3_relay" as const,
              connectorToken,
              tunnelId,
              tunnelName: allocation.tunnelName,
            },
          };
        }),

        reconcileOrigin: Effect.fn("relay.reverse_tunnel_provider.reconcile_origin")(
          function* (input) {
            if (!isLoopbackOrigin(input.origin)) {
              return yield* new ManagedEndpointOriginNotAllowed({
                userId: input.userId,
                environmentId: input.environmentId,
                host: input.origin.localHttpHost,
                port: input.origin.localHttpPort,
              });
            }
            const allocation = yield* allocations.get(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointProvisioningFailed({
                    ...input,
                    stage: "load-allocation",
                    cause,
                  }),
              ),
            );
            if (
              allocation === null ||
              allocation.tunnelId !== input.tunnelId ||
              allocation.dnsRecordId !== REVERSE_TUNNEL_DNS_RECORD_MARKER ||
              allocation.readyAt === null ||
              allocation.tunnelReleasedAt !== null
            ) {
              return "recovery_required" as const;
            }
            const recordedEndpoint = ManagedEndpointAllocations.resolveReadyManagedEndpoint({
              allocation,
              baseDomain: config.managedEndpointBaseDomain,
              relayIssuer: config.relayIssuer,
            });
            if (
              recordedEndpoint === null ||
              recordedEndpoint.httpBaseUrl !== input.endpoint.httpBaseUrl ||
              recordedEndpoint.wsBaseUrl !== input.endpoint.wsBaseUrl ||
              recordedEndpoint.providerKind !== input.endpoint.providerKind
            ) {
              return yield* new ManagedEndpointProvisioningFailed({
                ...input,
                stage: "verify-endpoint",
                reason: "endpoint-mismatch",
                hostname: allocation.hostname,
              });
            }
            if (
              allocation.origin?.localHttpHost !== input.origin.localHttpHost ||
              allocation.origin.localHttpPort !== input.origin.localHttpPort
            ) {
              const updated = yield* allocations
                .markReady({
                  userId: input.userId,
                  environmentId: input.environmentId,
                  tunnelId: input.tunnelId,
                  generation: allocation.generation,
                  origin: input.origin,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ManagedEndpointProvisioningFailed({
                        ...input,
                        stage: "sync-origin",
                        hostname: allocation.hostname,
                        tunnelId: input.tunnelId,
                        cause,
                      }),
                  ),
                );
              if (!updated) {
                return "recovery_required" as const;
              }
            }
            return "ready" as const;
          },
        ),

        prepareDeprovision,

        deprovision: Effect.fn("relay.reverse_tunnel_provider.deprovision")(function* (input) {
          const target =
            input.target !== undefined ? input.target : yield* prepareDeprovision(input);
          if (target === null) {
            return true;
          }
          const claimedGeneration = yield* allocations
            .claimDeprovision({
              userId: input.userId,
              environmentId: input.environmentId,
              generation: target.generation,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointDeprovisioningFailed({
                    ...input,
                    stage: "claim-deprovision",
                    ...(target.tunnelId ? { tunnelId: target.tunnelId } : {}),
                    cause,
                  }),
              ),
            );
          if (claimedGeneration === null) {
            return false;
          }
          if (target.tunnelId !== null) {
            hub.disconnectTunnel(target.tunnelId, "environment_unlinked");
          }
          return yield* allocations
            .removeClaimed({
              userId: input.userId,
              environmentId: input.environmentId,
              generation: claimedGeneration,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointDeprovisioningFailed({
                    ...input,
                    stage: "remove-allocation",
                    ...(target.tunnelId ? { tunnelId: target.tunnelId } : {}),
                    cause,
                  }),
              ),
            );
        }),

        release: Effect.fn("relay.reverse_tunnel_provider.release")(function* (input) {
          const allocation = yield* prepareDeprovision(input);
          if (allocation === null || allocation.tunnelId === null) {
            return true;
          }
          if (
            input.expectedTunnelId !== undefined &&
            allocation.tunnelId !== input.expectedTunnelId
          ) {
            return false;
          }
          const claimed = yield* allocations
            .withClaimedTunnel(
              {
                userId: input.userId,
                environmentId: input.environmentId,
                tunnelId: allocation.tunnelId,
                generation: allocation.generation,
              },
              allocations.claimRelease({
                userId: input.userId,
                environmentId: input.environmentId,
                tunnelId: allocation.tunnelId,
                generation: allocation.generation,
                ...(input.markReleased === true ? { markReleased: true } : {}),
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointDeprovisioningFailed({
                    ...input,
                    stage: "claim-release",
                    tunnelId: allocation.tunnelId!,
                    cause,
                  }),
              ),
            );
          if (Option.isNone(claimed) || claimed.value === null) {
            return false;
          }
          hub.disconnectTunnel(allocation.tunnelId, "tunnel_released");
          return true;
        }),
      });
    }),
  );
