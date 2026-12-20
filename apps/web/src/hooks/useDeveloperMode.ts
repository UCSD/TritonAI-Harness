import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { isHostedStaticApp } from "../hostedPairing";
import { primaryServerSettingsAtom } from "../state/server";

// Global navigation follows the primary server, independent of the selected project.
// Standalone hosted clients have no primary to save to and keep the full interface.
const developerModeAtom = Atom.make((get) => get(primaryServerSettingsAtom).developerMode);

export function useDeveloperMode(): boolean {
  const enabled = useAtomValue(developerModeAtom);
  return isHostedStaticApp() || enabled;
}
