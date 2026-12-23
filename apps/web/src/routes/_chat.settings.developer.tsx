import { createFileRoute } from "@tanstack/react-router";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { Switch } from "../components/ui/switch";
import { useDeveloperMode } from "../hooks/useDeveloperMode";
import {
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE,
  useUpdatePrimarySettings,
} from "../hooks/useSettings";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { expectsPrimaryEnvironment } from "../state/shell";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope } from "../state/session";

export const Route = createFileRoute("/_chat/settings/developer")({
  component: DeveloperSettings,
});

function DeveloperSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const enabled = useDeveloperMode();
  const available = expectsPrimaryEnvironment();
  const canWrite = useEnvironmentScope(usePrimaryEnvironmentId(), AuthSettingsWriteScope);
  const update = useUpdatePrimarySettings();
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt("Developer Mode")} hideTitle>
        <SettingsRow
          {...setting("developer-mode")}
          description={
            available
              ? gt(
                  "Show Git controls, Issues, Pull Requests, the terminal and developer settings. Agents can still write and run code when this is off.",
                )
              : isLocalEnvironmentDisabled()
                ? gt("The local environment is disabled.")
                : m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE)
          }
          control={
            <Switch
              aria-label={gt("Developer Mode")}
              checked={enabled}
              disabled={!available || !canWrite}
              onCheckedChange={(developerMode) => update({ developerMode })}
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
