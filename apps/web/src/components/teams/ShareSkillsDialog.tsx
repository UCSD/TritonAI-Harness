import type { EnvironmentId, ProjectId, TeamLocalSkill } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { useTeamProjectRequest } from "./TeamProjects";

/** Lets the user pick skills of their own to share with a linked project's team. Mount to open. */
export function ShareSkillsDialog({
  environmentId,
  projectId,
  teamName,
  onClose,
  onShared,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  teamName: string;
  onClose: () => void;
  /** At least one skill was shared. */
  onShared: () => void;
}) {
  const { run, busy, error } = useTeamProjectRequest(environmentId);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "skill list refresh",
    reportFailure: false,
  });
  const [skills, setSkills] = useState<readonly TeamLocalSkill[] | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [reading, setReading] = useState<{ localPath: string; text: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useStableCallback(async () => {
    const result = await run({ action: "skill-local", projectId });
    if (result && !("error" in result)) setSkills(result.localSkills ?? []);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the user's own skills when the dialog opens.
  useEffect(() => {
    void load();
  }, [load]);
  const shareable = (skill: TeamLocalSkill) => !skill.problem && !skill.sharedPath;
  const selected = (skills ?? []).filter(
    (skill) => shareable(skill) && chosen.has(skill.localPath),
  );
  const working = busy || refreshing;
  const toggle = (localPath: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(localPath)) next.add(localPath);
      return next;
    });
  const read = async (localPath: string) => {
    if (reading?.localPath === localPath) return setReading(null);
    const result = await run({ action: "skill-local-read", projectId, localPath });
    if (!result || "error" in result || result.localText === undefined) return;
    setReading({ localPath, text: result.localText });
    // What is shared is the text just shown, even if the file changed after it was listed.
    setSkills(
      (current) =>
        current?.map((skill) =>
          skill.localPath === localPath && result.version
            ? { ...skill, version: result.version }
            : skill,
        ) ?? null,
    );
  };
  const refresh = async () => {
    setProblem(null);
    setRefreshing(true);
    await refreshProviders({ environmentId, input: {} });
    setRefreshing(false);
    await load();
  };
  const share = async () => {
    setProblem(null);
    let shared = false;
    for (const skill of selected) {
      const result = await run({
        action: "skill-share",
        projectId,
        localPath: skill.localPath,
        version: skill.version,
      });
      if (!result || "error" in result) {
        // The rest stay chosen, and the list shows a skill that changed as it is now.
        if (shared) onShared();
        const cause = result?.error;
        await load();
        setReading(null);
        setProblem(
          `“${skill.title}” wasn’t shared. ${cause instanceof Error ? cause.message : "Try again."}`,
        );
        return;
      }
      shared = true;
      setSkills(
        (current) =>
          current?.map((entry) =>
            entry.localPath === skill.localPath
              ? {
                  ...entry,
                  sharedPath:
                    result.sharedSkills?.find((item) => item.localPath === skill.localPath)?.path ??
                    skill.localPath,
                }
              : entry,
          ) ?? null,
      );
    }
    onShared();
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Share your skills with {teamName}</DialogTitle>
          <DialogDescription>
            Everyone in {teamName} can read them and turn them on. When you edit one on this
            computer, the team gets the new version within a minute, and anyone using it gets it
            automatically.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {(problem ?? error) ? (
            <p role="alert" className="text-sm text-destructive">
              {problem ?? error}
            </p>
          ) : null}
          {skills === null ? (
            error ? null : (
              <p className="text-sm text-muted-foreground">Looking for your skills…</p>
            )
          ) : skills.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              You don’t have any skills of your own here yet. Skills from UCSD, plugins, and Harness
              aren’t listed, because your team can already get them.
            </p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {skills.map((skill) => (
                <li key={skill.localPath} className="space-y-2 p-3">
                  <div className="flex items-start gap-3">
                    <Checkbox
                      className="mt-0.5"
                      aria-label={`Share ${skill.title}`}
                      checked={Boolean(skill.sharedPath) || chosen.has(skill.localPath)}
                      disabled={working || !shareable(skill)}
                      onCheckedChange={() => toggle(skill.localPath)}
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="flex items-center gap-2 text-sm font-medium">
                        <span className="truncate">{skill.title}</span>
                        {skill.sharedPath ? (
                          <Badge size="sm" variant="success">
                            Shared
                          </Badge>
                        ) : null}
                      </p>
                      {skill.description ? (
                        <p className="text-xs text-muted-foreground">{skill.description}</p>
                      ) : null}
                      {skill.problem ? (
                        <p className="text-xs text-warning-foreground">{skill.problem}</p>
                      ) : skill.otherFiles && !skill.sharedPath ? (
                        <p className="text-xs text-warning-foreground">
                          Only its instructions are shared. Its scripts and other files aren’t.
                        </p>
                      ) : null}
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={working}
                      aria-expanded={reading?.localPath === skill.localPath}
                      aria-label={`Read ${skill.title}`}
                      onClick={() => void read(skill.localPath)}
                    >
                      {reading?.localPath === skill.localPath ? "Hide" : "Read"}
                    </Button>
                  </div>
                  {reading?.localPath === skill.localPath ? (
                    <pre
                      aria-label={`What the team gets from ${skill.title}`}
                      className="max-h-64 overflow-auto rounded-lg border border-border bg-muted/40 p-3 text-xs whitespace-pre-wrap"
                    >
                      {reading.text}
                    </pre>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button
            className="sm:mr-auto"
            variant="ghost"
            disabled={working}
            onClick={() => void refresh()}
          >
            {refreshing ? "Refreshing…" : "Refresh list"}
          </Button>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={working || selected.length === 0} onClick={() => void share()}>
            {selected.length > 1 ? `Share ${selected.length} skills` : "Share skill"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
