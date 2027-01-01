import type { TeamProjectLink } from "@t3tools/contracts";
import { createLucideIcon, UsersIcon } from "lucide-react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Lucide's `users` with its `-off` slash, which it doesn't draw itself. */
const UsersOffIcon = createLucideIcon("users-off", [
  ["path", { d: "M6.554 3.835a4 4 0 0 1 5.611 5.611", key: "head-top" }],
  ["path", { d: "M8.742 10.992a4 4 0 0 1-3.734-3.734", key: "head-bottom" }],
  ["path", { d: "M12 15H6a4 4 0 0 0-4 4v2", key: "body" }],
  ["path", { d: "M16 21v-2", key: "body-end" }],
  ["path", { d: "M16 3.128a4 4 0 0 1 0 7.744", key: "second-head" }],
  ["path", { d: "M19 15.13a4 4 0 0 1 3 3.87", key: "second-body" }],
  ["path", { d: "m2 2 20 20", key: "slash" }],
]);

export interface ThreadTeamSharing {
  readonly shared: boolean;
  readonly label: string;
}

/**
 * Whether a thread's work goes to its project's team, or null outside a team project. This is what
 * was chosen; the composer says when sharing is waiting for something.
 */
export function threadTeamSharing(
  link: TeamProjectLink | null,
  thread: { readonly teamSharingOffAt?: string | null },
): ThreadTeamSharing | null {
  if (link === null) return null;
  const shared = thread.teamSharingOffAt == null && link.readOnly !== true;
  return {
    shared,
    label: shared ? `Shares with ${link.teamName}` : `Not shared with ${link.teamName}`,
  };
}

/** A thread row's mark: people when its work is shared, crossed out when it is kept out. */
export function ThreadTeamSharingIcon({
  sharing,
  className,
}: {
  sharing: ThreadTeamSharing;
  className?: string;
}) {
  const Icon = sharing.shared ? UsersIcon : UsersOffIcon;
  return <Icon role="img" aria-label={sharing.label} className={className} />;
}

/** The team every project in a folder is linked to, or null when any of them isn't. */
export function folderTeamProject(
  links: readonly (TeamProjectLink | undefined)[],
): TeamProjectLink | null {
  const [first] = links;
  return first && links.every((link) => link?.teamId === first.teamId) ? first : null;
}

/** Marks a project folder as a team's. */
export function TeamProjectBadge({ link }: { link: TeamProjectLink | null }) {
  if (link === null) return null;
  const label = `Linked to ${link.teamName}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className="inline-flex shrink-0 items-center text-sidebar-muted-foreground"
        />
      }
      label={label}
    >
      <UsersIcon aria-hidden className="size-3.5" />
    </SharedTooltipTrigger>
  );
}
