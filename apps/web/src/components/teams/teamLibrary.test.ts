import { formatTeamNote, type TeamMember, type TeamStorageStatus } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  canRemoveTeamDocument,
  teamDailyBody,
  teamDayLabel,
  teamDocumentBody,
  teamLibrary,
} from "./teamLibrary";

type TeamFile = TeamStorageStatus["files"][number];
const device = "dddddddd-0000-4000-a000-000000000001";
const folder = (letter: string) => letter.repeat(43);
const member = (letter: string, displayName: string): TeamMember => ({
  identityId: folder(letter),
  displayName,
  email: `${displayName.toLowerCase()}@ucsd.edu`,
  role: "member",
});
const file = (path: string, more: Partial<TeamFile> = {}): TeamFile => ({
  id: path,
  path,
  etag: "e",
  size: 1,
  ...more,
});
const named = (title: string, hidden = false) => ({ title, description: "", hidden });

it("sorts a folder into days, documents, skills, and files it can't open", () => {
  const library = teamLibrary(
    [
      file(`Memory/${folder("a")}/${device}/11111111-0000-4000-a000-000000000001.md`, {
        modifiedAt: "2026-12-01T00:00:00Z",
        summary: named("Old note"),
      }),
      file(`SOPs/${folder("z")}/${device}/22222222-0000-4000-a000-000000000001.md`, {
        modifiedAt: "2026-12-30T00:00:00Z",
        summary: named("New SOP"),
      }),
      file(`Skills/${folder("b")}/${device}/33333333-0000-4000-a000-000000000001.md`, {
        summary: named("Hidden", true),
      }),
      file(`Memory/${folder("b")}/${device}/44444444-0000-4000-a000-000000000001.md`),
      file(`Daily/${folder("b")}/2026-12/2026-12-30 device.md`, {
        summary: { title: "", description: "Audit prep", hidden: false },
      }),
      file(`Daily/${folder("a")}/2026-12/2026-12-31 device.md`),
      file(`Daily/${folder("a")}/device.changes.json`),
      file("Daily/readme.md"),
      file(`SOPs/${folder("a")}/Added in SharePoint.md`),
      file("Budget.xlsx"),
    ],
    [member("a", "Alice"), member("b", "Bob")],
    "ALICE@ucsd.edu",
  );
  expect(library.days).toEqual([
    { day: "2026-12-31", entries: [expect.objectContaining({ author: "You", threads: "" })] },
    {
      day: "2026-12-30",
      entries: [expect.objectContaining({ author: "Bob", threads: "Audit prep" })],
    },
  ]);
  expect(library.documents.map(({ title, kind, author }) => [title, kind, author])).toEqual([
    ["New SOP", "sop", "A former member"],
    ["Old note", "memory", "You"],
    ["Note 44444444", "memory", "Bob"],
  ]);
  expect(library.skills).toEqual([
    expect.objectContaining({ author: "Bob", warning: expect.stringContaining("won’t use it") }),
  ]);
  expect(library.others.map((other) => other.path)).toEqual([
    "Budget.xlsx",
    "Daily/readme.md",
    `SOPs/${folder("a")}/Added in SharePoint.md`,
  ]);
});

it("offers to remove a teammate's note only to an owner", () => {
  const members = [member("a", "Alice"), member("b", "Bob")];
  const note = (author: string) =>
    ({ kind: "memory", path: `Memory/${folder(author)}/d/n.md` }) as const;
  const sop = { kind: "sop", path: `SOPs/${folder("b")}/d/s.md` } as const;
  const can = (
    role: "owner" | "member" | "reader",
    document: typeof sop | ReturnType<typeof note>,
  ) =>
    canRemoveTeamDocument(
      { role, canManage: role === "owner", members },
      { email: "ALICE@ucsd.edu" },
      document,
    );
  expect(can("member", note("a"))).toBe(true);
  expect(can("member", note("b"))).toBe(false);
  expect(can("member", sop)).toBe(true);
  expect(can("owner", note("b"))).toBe(true);
  expect(can("reader", note("a"))).toBe(false);
});

it("names days by the reader's calendar, across a month and a year", () => {
  const now = new Date(2027, 0, 1, 8);
  expect(teamDayLabel("2027-01-01", now)).toBe("Today");
  expect(teamDayLabel("2026-12-31", now)).toBe("Yesterday");
  expect(teamDayLabel("2026-12-30", now)).toContain("2026");
});

it("shows what a document says without the header its title and details come from", () => {
  const note = { title: "Close", project: "Finance", text: "Post accruals.\n\n## Cutoff\n\nJan 4" };
  expect(teamDocumentBody(formatTeamNote(note))).toBe(note.text);
  expect(teamDocumentBody("Written by hand\n\nin SharePoint")).toBe(
    "Written by hand\n\nin SharePoint",
  );
  expect(
    teamDailyBody(
      "---\nteam: x\n---\n\n# 2026-12-31: Bob\n\n## Audit prep\n\nProject: Finance · Thread: 9f8e-1 · 09:12–10:40\n\nDone.",
    ),
  ).toBe("## Audit prep\n\nProject: Finance · 09:12–10:40\n\nDone.");
});
