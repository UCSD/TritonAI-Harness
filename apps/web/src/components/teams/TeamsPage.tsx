import type { AccountProfile, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { ChevronDownIcon, LockKeyholeIcon, UserIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { createPortal } from "react-dom";
import { isElectron } from "../../env";
import { useUcsdAccount } from "../../hooks/useUcsdAccount";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { TeamWorkspace } from "./TeamWorkspace";
import { useTeamsEnabled } from "./useTeamsEnabled";
import { useTeamsPermission, useTeamsPermissionPending } from "./useTeamsPermission";

export function TeamsPage({
  linkProject,
  initialEnvironmentId,
}: {
  /** Opens on this project's environment and offers to link it to the open team. */
  linkProject: { environmentId: EnvironmentId; projectId: ProjectId } | null;
  initialEnvironmentId?: EnvironmentId;
}) {
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const [chosen, setChosen] = useState<EnvironmentId | null>(
    initialEnvironmentId ?? linkProject?.environmentId ?? null,
  );
  // The account's menu belongs in the header, but only its environment's view knows the account.
  const [accountSlot, setAccountSlot] = useState<HTMLElement | null>(null);
  const environmentId = chosen ?? primary;
  return (
    <SidebarInset>
      <div className="flex min-h-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron}>
          <h1 className="text-sm font-medium">Teams</h1>
          {environments.length > 1 ? (
            <Select
              value={environmentId}
              onValueChange={(value) => {
                if (value !== null) setChosen(value);
              }}
            >
              <SelectTrigger size="xs" variant="ghost" aria-label="Environment">
                <SelectValue>
                  {environments.find((entry) => entry.environmentId === environmentId)?.label}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {environments.map((entry) => (
                  <SelectItem key={entry.environmentId} value={entry.environmentId}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <div ref={setAccountSlot} className="ms-auto flex min-w-0 items-center" />
        </WorkspacePageHeader>
        <div className="flex min-h-0 flex-1 flex-col border-t border-border">
          {environmentId ? (
            <TeamAccount
              key={environmentId}
              environmentId={environmentId}
              linkProjectId={
                environmentId === linkProject?.environmentId ? linkProject.projectId : null
              }
              accountSlot={accountSlot}
            />
          ) : (
            <Unavailable>Connect to an environment to use Teams.</Unavailable>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}

function Unavailable({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <Empty>
      <EmptyHeader>
        {title ? <EmptyTitle>{title}</EmptyTitle> : null}
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

export function TeamAccount({
  environmentId,
  linkProjectId,
  accountSlot = null,
}: {
  environmentId: EnvironmentId;
  linkProjectId: ProjectId | null;
  /** Where the signed-in account's menu goes. */
  accountSlot?: HTMLElement | null;
}) {
  const allowed = useTeamsPermission(environmentId);
  const checkingPermission = useTeamsPermissionPending(environmentId);
  const enabled = useTeamsEnabled(environmentId);
  const config = useServerConfigs().get(environmentId);
  if (!config) return null;
  if (config.environment.capabilities.teams !== true)
    return (
      <Unavailable>
        Teams isn’t part of the TritonAI Harness release on this environment. It is available in
        Nightly.
      </Unavailable>
    );
  if (!allowed && checkingPermission) return null;
  if (!allowed)
    return (
      <Unavailable>
        Your connection does not have permission to use Teams on this environment.
      </Unavailable>
    );
  if (!enabled)
    return (
      <Unavailable title="Teams is turned off on this environment">
        Whoever manages this environment turned Teams off. Sharing and team skills are paused here,
        and existing teams and project links are kept.
      </Unavailable>
    );
  return (
    <EnabledTeamAccount
      environmentId={environmentId}
      linkProjectId={linkProjectId}
      accountSlot={accountSlot}
    />
  );
}

function AccountMenu({
  profile,
  busy,
  canSignOut,
  onRefresh,
  onSignOut,
}: {
  profile: AccountProfile;
  busy: boolean;
  canSignOut: boolean;
  onRefresh: () => void;
  onSignOut: () => void;
}) {
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="sm" variant="ghost" aria-label={`Account: ${profile.displayName}`} />}
      >
        <UserIcon />
        <span className="max-w-48 truncate max-sm:hidden">{profile.displayName}</span>
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>{profile.email}</MenuGroupLabel>
          <MenuItem disabled={busy} onClick={onRefresh}>
            Refresh account
          </MenuItem>
          <MenuItem disabled={busy || !canSignOut} onClick={onSignOut}>
            Sign out
          </MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

function EnabledTeamAccount({
  environmentId,
  linkProjectId,
  accountSlot,
}: {
  environmentId: EnvironmentId;
  linkProjectId: ProjectId | null;
  accountSlot: HTMLElement | null;
}) {
  const { account, busy, error, controller, canSignIn, canSignOut } = useUcsdAccount(environmentId);
  const profile = account?.status === "signed-in" ? account.profile : null;
  const problem = error ? (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : null;
  if (profile)
    return (
      <>
        {accountSlot
          ? createPortal(
              <AccountMenu
                profile={profile}
                busy={busy}
                canSignOut={canSignOut}
                onRefresh={() => void controller.check()}
                onSignOut={() => void controller.signOut()}
              />,
              accountSlot,
            )
          : null}
        {problem ? <div className="px-6 pt-4">{problem}</div> : null}
        <TeamWorkspace
          key={`${profile.issuer}:${profile.subject}`}
          environmentId={environmentId}
          profile={profile}
          linkProjectId={linkProjectId}
        />
      </>
    );
  const pending = account?.status === "pending";
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <LockKeyholeIcon />
        </EmptyMedia>
        <EmptyTitle>{pending ? "Finish signing in" : "Work together, privately"}</EmptyTitle>
        <EmptyDescription>
          {pending
            ? "Continue in your browser. This page updates by itself."
            : account && !account.configured
              ? "UC San Diego sign-in is not configured on this environment yet."
              : "Share daily summaries, documents, and skills with the people you invite. Sign in with your UC San Diego account to start."}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        {pending ? (
          <>
            {account.userCode ? (
              <p role="status" className="text-sm">
                Confirm this code matches:{" "}
                <strong className="font-mono tracking-widest">{account.userCode}</strong>
              </p>
            ) : null}
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="outline" onClick={() => void controller.reopenBrowser()}>
                Reopen browser
              </Button>
              <Button
                variant="ghost"
                disabled={busy || !canSignOut}
                onClick={() => void controller.signOut()}
              >
                Cancel sign-in
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap justify-center gap-2">
            <Button
              disabled={busy || !account?.configured || !canSignIn}
              onClick={() => void controller.signIn()}
            >
              {account ? "Sign in with UC San Diego" : "Checking account…"}
            </Button>
            {error || (account && !account.configured) ? (
              <Button variant="ghost" disabled={busy} onClick={() => void controller.check()}>
                Try again
              </Button>
            ) : null}
          </div>
        )}
        {problem}
      </EmptyContent>
    </Empty>
  );
}
