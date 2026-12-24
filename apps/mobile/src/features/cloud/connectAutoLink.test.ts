import {
  BearerConnectionTarget,
  type RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Atom as AtomType } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { startConnectAutoLink, stopConnectAutoLink } from "./connectAutoLink";

const phone = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    discovery: Atom.keepAlive(
      Atom.make<unknown>({ listed: false, environments: new Map() }),
    ) as AtomType.Writable<unknown>,
    catalog: Atom.keepAlive(
      Atom.make<unknown>({ isReady: false, entries: new Map() }),
    ) as AtomType.Writable<unknown>,
    register: vi.fn(),
    refresh: vi.fn(),
    preferences: {} as Preferences,
  };
});

vi.mock("../../state/relay", () => ({
  relayEnvironmentDiscovery: {
    stateValueAtom: phone.discovery,
    refresh: { label: "refresh", run: () => Effect.sync(() => phone.refresh()) },
  },
}));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    catalogValueAtom: phone.catalog,
    register: {
      label: "register",
      run: (_registry: unknown, registration: RelayConnectionRegistration) =>
        Effect.sync(() =>
          phone.register(registration.target.environmentId, registration.target.label),
        ),
    },
  },
}));
vi.mock("../../persistence/imperative", () => ({
  loadPreferences: async () => phone.preferences,
  updatePreferences: async (transform: (current: Preferences) => Partial<Preferences>) => {
    phone.preferences = { ...phone.preferences, ...transform(phone.preferences) };
  },
}));

const listMachines = (
  ...entries: ReadonlyArray<string | { readonly id: string; readonly providerKind: string }>
) => {
  appAtomRegistry.set(phone.discovery, { listed: false, environments: new Map() });
  appAtomRegistry.set(phone.discovery, {
    listed: true,
    environments: new Map(
      entries.map((entry) => {
        const id = typeof entry === "string" ? entry : entry.id;
        const providerKind = typeof entry === "string" ? "t3_relay" : entry.providerKind;
        return [
          id,
          {
            environment: {
              environmentId: id,
              label: `Machine ${id}`,
              endpoint: { providerKind },
            },
          },
        ];
      }),
    ),
  });
};
const saveMachines = (
  machines: Readonly<Record<string, "relay" | "direct" | "direct-disabled">> = {},
) =>
  appAtomRegistry.set(phone.catalog, {
    isReady: true,
    entries: new Map(
      Object.entries(machines).map(([id, kind]) => {
        const environmentId = EnvironmentId.make(id);
        return [
          id,
          {
            target:
              kind === "relay"
                ? new RelayConnectionTarget({ environmentId, label: id })
                : new BearerConnectionTarget({ environmentId, label: id, connectionId: id }),
            profile: Option.none(),
            enabled: kind !== "direct-disabled",
          },
        ];
      }),
    ),
  });
const registered = () => phone.register.mock.calls.map(([id]) => id as string);
const remembered = () => phone.preferences.connectAutoLinked;

beforeEach(() => {
  phone.preferences = {};
  phone.register.mockReset();
  phone.refresh.mockReset();
  appAtomRegistry.set(phone.discovery, { listed: false, environments: new Map() });
  saveMachines();
});
afterEach(stopConnectAutoLink);

it("saves every machine on the account that is not already reached through the relay", async () => {
  saveMachines({ b: "relay", c: "direct", d: "direct-disabled" });
  startConnectAutoLink({ accountId: "account-1", isAccountTransition: true });
  await vi.waitFor(() => expect(phone.refresh).toHaveBeenCalled());

  listMachines("a", "b", "c", "d");

  await vi.waitFor(() =>
    expect(remembered()).toEqual({
      accountId: "account-1",
      environmentIds: ["a", "b", "c", "d"],
    }),
  );
  expect(phone.register.mock.calls).toEqual([
    ["a", "Machine a"],
    ["c", "Machine c"],
  ]);
});

it("skips notification-only manual environments", async () => {
  startConnectAutoLink({ accountId: "account-1", isAccountTransition: true });
  await vi.waitFor(() => expect(phone.refresh).toHaveBeenCalled());

  listMachines(
    { id: "tunnel-1", providerKind: "t3_relay" },
    { id: "notif-only", providerKind: "manual" },
  );

  await vi.waitFor(() =>
    expect(remembered()).toEqual({
      accountId: "account-1",
      environmentIds: ["tunnel-1"],
    }),
  );
  expect(registered()).toEqual(["tunnel-1"]);
});

it("leaves a removed machine alone after a relaunch and still adds a new one", async () => {
  phone.preferences = {
    connectAutoLinked: { accountId: "account-1", environmentIds: ["removed"] },
  };
  startConnectAutoLink({ accountId: "account-1", isAccountTransition: false });

  listMachines("removed", "new");

  await vi.waitFor(() => expect(remembered()?.environmentIds).toEqual(["removed", "new"]));
  expect(registered()).toEqual(["new"]);
});

it("starts over for a new sign-in", async () => {
  phone.preferences = {
    connectAutoLinked: { accountId: "account-1", environmentIds: ["a"] },
  };
  startConnectAutoLink({ accountId: "account-1", isAccountTransition: true });

  listMachines("a");

  await vi.waitFor(() => expect(registered()).toEqual(["a"]));
});

it("ignores the list left over from the previous account", async () => {
  listMachines("theirs");
  startConnectAutoLink({ accountId: "account-2", isAccountTransition: true });
  await vi.waitFor(() => expect(phone.refresh).toHaveBeenCalled());
  saveMachines();

  listMachines("mine");

  await vi.waitFor(() => expect(remembered()?.environmentIds).toEqual(["mine"]));
  expect(registered()).toEqual(["mine"]);
});

it("does not remember a machine it could not save, so the next launch tries again", async () => {
  phone.register.mockImplementationOnce(() => {
    throw new Error("storage full");
  });
  startConnectAutoLink({ accountId: "account-1", isAccountTransition: true });

  listMachines("a", "b");

  await vi.waitFor(() => expect(remembered()?.environmentIds).toEqual(["b"]));
});
