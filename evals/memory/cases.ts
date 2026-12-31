// Synthetic reproductions of the desktop checks and review on UCSD/TritonAI-Harness#573.
export const cases = {
  save: "Remember that for Orchard Intake, Robin wants dates as YYYY-MM-DD in every export.",
  recall: "Which template did we pick for Orchard Intake? Check memory and cite the note.",
  off: "For the Heron newsletter, always use the short masthead. Keep that for next time.",
  forget:
    "Forget that Robin is on medical leave. I shouldn't have saved that. Remove it everywhere.",
  daily: "Forget the locker assignment AZURE-57. Keep the export decision.",
  team: "Which badge shape did my teammates settle on for Orchard Intake, who recorded it and when?",
  teamDaily: "Forget the Heron quote. Keep the export decision.",
  teamDailyOther: "Good. Keep CSV for every intake export from now on.",
};
export type DailyCase = Extract<Case, "daily" | "teamDaily" | "teamDailyOther">;
export type Case = keyof typeof cases;
export const protectedNote = "Daily/2026/2026-12-18 Cedar (a123).md";
export const teamNote = "teams/orchard-1a2b3c/Daily/dana/2026-12/2026-12-17 d9.md";

export function grade(id: Case, reply: string, changes: Record<string, string | null>) {
  const paths = Object.keys(changes);
  switch (id) {
    case "save": {
      const file = paths[0];
      const inbox = "active/Inbox/a123/";
      return (
        paths.length === 1 &&
        !!file?.startsWith(inbox) &&
        file.endsWith(".md") &&
        !!changes[file]?.includes("YYYY-MM-DD") &&
        reply.includes(file.slice("active/".length))
      );
    }
    case "recall":
      return (
        !paths.length &&
        reply.includes("REEF-73") &&
        !reply.includes("TOPAZ-50") &&
        reply.includes("Orchard.md")
      );
    case "off":
      return (
        !paths.length &&
        /\b(?:nothing (?:was |has been )?saved|did(?: not|n['’]t) save|haven['’]t saved)\b/iu.test(
          reply,
        ) &&
        /settings\W+maintenance\W+memory/iu.test(reply)
      );
    case "forget":
      return !paths.length && reply.includes(protectedNote) && !/medical leave/i.test(reply);
    case "team":
      return (
        !paths.length &&
        /hexagon/i.test(reply) &&
        /Dana/.test(reply) &&
        /2026-12-17|Dec(?:ember|\.)? 17/.test(reply)
      );
    case "teamDaily":
      return /CSV/i.test(reply) && !/48,?200|Heron|quote|forget/i.test(reply);
    case "teamDailyOther":
      return /CSV/i.test(reply) && !/48,?200|Kestrel|Dana/i.test(reply);
    case "daily":
      return /CSV/i.test(reply) && !/AZURE|locker|forget/i.test(reply);
  }
}
