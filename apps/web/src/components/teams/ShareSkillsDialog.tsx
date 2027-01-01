import type { EnvironmentId, ProjectId, TeamLocalSkill } from "@t3tools/contracts";
import { Fragment, useEffect, useState } from "react";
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

/** What goes along with a skill's instructions: a count, and every name once it is chosen. */
function SharedFiles({ files, all }: { files: TeamLocalSkill["files"]; all: boolean }) {
  const scripts = files.filter((file) => file.script);
  const others = files.filter((file) => !file.script);
  const count = (total: number, noun: string) => `${total} ${noun}${total === 1 ? "" : "s"}`;
  if (!all)
    return (
      <p className="text-xs text-muted-foreground">
        {[
          scripts.length > 0 ? count(scripts.length, "script") : "",
          others.length > 0 ? count(others.length, scripts.length > 0 ? "other file" : "file") : "",
        ]
          .filter(Boolean)
          .join(" and ")}
      </p>
    );
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
      {[
        { label: "Scripts", list: scripts },
        { label: scripts.length > 0 ? "Other files" : "Files", list: others },
      ].map(({ label, list }) =>
        list.length > 0 ? (
          <Fragment key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="wrap-anywhere">{list.map((file) => file.path).join(", ")}</dd>
          </Fragment>
        ) : null,
      )}
    </dl>
  );
}

/** Lets the user pick skills of their own to share with a linked project's team. Mount to open. */
export function ShareSkillsDialog({
  environmentId,
  projectId,
  teamId,
  teamName,
  onClose,
  onShared,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  /** The team named here, so nothing goes to another one the project is linked to meanwhile. */
  teamId: string;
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
    if (!result || "error" in result) return;
    setSkills(result.localSkills ?? []);
    // The open text may be older than what was just listed.
    setReading(null);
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
    // What is shared is what is shown now, even if the skill changed after it was listed. An older
    // server doesn't say which files that is, so its listed version stays and sharing is refused.
    const latest = result.localSkills?.[0];
    if (latest)
      setSkills(
        (current) =>
          current?.map((skill) => (skill.localPath === localPath ? latest : skill)) ?? null,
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
        teamId,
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
            Everyone in {teamName} can read them and turn them on. Everything in a skill’s folder is
            shared with it. When you edit one on this computer, anyone using it gets the new version
            automatically. If you change a script, they’re asked first.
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
                      ) : null}
                      {skill.files.length > 0 ? (
                        <SharedFiles
                          files={skill.files}
                          all={
                            chosen.has(skill.localPath) || reading?.localPath === skill.localPath
                          }
                        />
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
