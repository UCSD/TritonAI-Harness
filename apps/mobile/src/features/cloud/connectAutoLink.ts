import {
  connectionRoutes,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { isManagedTunnelProviderKind } from "@t3tools/contracts/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settlePromise,
} from "@t3tools/client-runtime/state/runtime";

import { environmentCatalog } from "../../connection/catalog";
import { loadPreferences, updatePreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { relayEnvironmentDiscovery } from "../../state/relay";

let stop: (() => Promise<void>) | null = null;
let lastDrain: Promise<void> = Promise.resolve();

export function stopConnectAutoLink(): Promise<void> {
  if (stop) {
    const drain = stop();
    stop = null;
    lastDrain = drain;
    return drain;
  }
  return lastDrain;
}

/**
 * Saves every machine linked to the account on this phone, now and as more are linked. Each one is
 * brought in once, so a machine removed here stays removed until the next sign-in.
 */
export function startConnectAutoLink(input: {
  readonly accountId: string;
  /** A sign-in rather than a relaunch: signing out dropped the saved machines, so start over. */
  readonly isAccountTransition: boolean;
}): void {
  stopConnectAutoLink();
  let stopped = false;
  let running = false;
  let changed = false;
  let sawFreshList = false;
  let linked: ReadonlySet<string> | null = null;
  let activeSync: Promise<void> | null = null;
  const failed = new Set<string>();

  const persist = async (next: ReadonlySet<string>) => {
    linked = next;
    await updatePreferences(() => ({
      connectAutoLinked: { accountId: input.accountId, environmentIds: [...next] },
    }));
  };

  const linkListed = async () => {
    const discovery = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    if (stopped || linked === null || !sawFreshList) return;
    if (!discovery.listed || !catalog.isReady) return;
    const previous = linked;
    // Forgetting machines the account no longer lists lets one that is linked again come back.
    const next = new Set([...previous].filter((id) => discovery.environments.has(id)));
    for (const [id, { environment }] of discovery.environments) {
      if (stopped) return;
      // Notification-only (`manual`) entries cannot be connected through the managed relay.
      if (!isManagedTunnelProviderKind(environment.endpoint.providerKind)) continue;
      if (next.has(id) || failed.has(id)) continue;
      const saved = catalog.entries.get(environment.environmentId);
      const settled =
        saved !== undefined &&
        (!saved.enabled ||
          connectionRoutes(saved).some((route) => route.target._tag === "RelayConnectionTarget"));
      if (!settled) {
        const result = await runAtomCommand(
          appAtomRegistry,
          environmentCatalog.register,
          new RelayConnectionRegistration({
            target: new RelayConnectionTarget({
              environmentId: environment.environmentId,
              label: environment.label,
            }),
          }),
          { label: "connect environment auto-link" },
        );
        if (stopped) return;
        if (result._tag === "Failure") {
          failed.add(id);
          continue;
        }
      }
      next.add(id);
    }
    if (stopped) return;
    if (next.size !== previous.size || [...next].some((id) => !previous.has(id))) {
      await persist(next);
    }
  };

  const sync = () => {
    if (stopped) return;
    changed = true;
    if (running) return;
    running = true;
    const run = settlePromise(async () => {
      while (changed && !stopped) {
        changed = false;
        await linkListed();
      }
    }).then((result) => {
      running = false;
      if (activeSync === run) activeSync = null;
      reportAtomCommandResult(result, { label: "connect auto-link" });
    });
    activeSync = run;
  };

  const unsubscribeDiscovery = appAtomRegistry.subscribe(
    relayEnvironmentDiscovery.stateValueAtom,
    (state) => {
      // A list already present may be the previous account's; every refresh first clears it.
      if (!state.listed) sawFreshList = true;
      else sync();
    },
    { immediate: true },
  );
  const unsubscribeCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, sync);

  const bootstrap = settlePromise(async () => {
    if (input.isAccountTransition) {
      await persist(new Set());
    } else {
      const saved = (await loadPreferences()).connectAutoLinked;
      linked = new Set(saved?.accountId === input.accountId ? saved.environmentIds : []);
    }
    if (stopped) return;
    sync();
    await runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      label: "connect auto-link discovery",
    });
  }).then((result) => reportAtomCommandResult(result, { label: "connect auto-link" }));

  stop = async () => {
    stopped = true;
    unsubscribeDiscovery();
    unsubscribeCatalog();
    await Promise.all([bootstrap, activeSync].filter((p): p is Promise<void> => p !== null));
  };
}
