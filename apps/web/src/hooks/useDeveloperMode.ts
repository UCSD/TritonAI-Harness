import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { expectsPrimaryEnvironment } from "../state/shell";
import { primaryServerSettingsAtom } from "../state/server";

// Global navigation follows the primary server, independent of the selected project.
// Hosted and remote-only clients have no primary to save to and keep the full interface.
// The desktop check uses synchronous IPC, so share it across subscribers.
const developerModeAtom = Atom.make(
  (get) => !expectsPrimaryEnvironment() || get(primaryServerSettingsAtom).developerMode,
);

export function useDeveloperMode(): boolean {
  return useAtomValue(developerModeAtom);
}
