import {
  EnvironmentId,
  formatTeamNote,
  TeamsError,
  TeamStorageCommand,
  type TeamStorageStatus,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { type Locator, page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  calls: [] as TeamStorageCommand[],
  reply: {} as Partial<
    Record<
      TeamStorageCommand["action"],
      () => Partial<TeamStorageStatus> | TeamsError | Promise<Partial<TeamStorageStatus>>
    >
  >,
  connected: true,
  confirm: vi.fn(async (_message: string) => true),
}));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({
    dialogs: { confirm: mocks.confirm },
    shell: { openExternal: async () => {} },
  }),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { teamStorage: "storage" } }));
vi.mock("../ChatMarkdown", () => ({ default: ({ text }: { text: string }) => <p>{text}</p> }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    () =>
    async ({ input }: { input: TeamStorageCommand }) => {
      mocks.calls.push(input);
      const answer = (await mocks.reply[input.action]?.()) ?? {};
      if ("_tag" in answer) return { _tag: "Failure", cause: Cause.fail(answer) };
      return {
        _tag: "Success",
        value: {
          ...status,
          status: mocks.connected ? "connected" : "disconnected",
          ...answer,
        },
      };
    },
}));

import { AddTeamDocumentDialog } from "./AddTeamDocumentDialog";
import { type OpenTeamDocument, TeamDocumentDialog } from "./TeamDocumentDialog";
import { useTeamStorage } from "./TeamSharedStorage";

const environmentId = EnvironmentId.make("env");
const teamId = "11111111-2222-4333-8444-555555555555";
const path = `Memory/${"a".repeat(43)}/device/record.md`;
const status: TeamStorageStatus = {
  status: "connected",
  account: null,
  flowId: null,
  userCode: null,
  verificationUri: null,
  expiresAt: null,
  retryAfterSeconds: 1,
  document: null,
  files: [],
};
const owner = { by: "Alice Owner", at: "2026-10-08T12:00:00.000Z" };
const editor = { by: "Bob Editor", at: "2026-10-09T12:00:00.000Z" };
const current = { path, etag: "e2", text: "Current text", lastChange: editor };
const note: OpenTeamDocument = { path, title: "Close", kind: "memory", author: "Alice" };

function setup(document = current) {
  mocks.calls = [];
  mocks.connected = true;
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.reply = { "read-file": () => ({ document }) };
}
const onConnected = vi.fn();
function View({
  opened = note,
  canWrite = true,
  canRemove = canWrite,
  adding = false,
  onClose = () => {},
}: {
  opened?: OpenTeamDocument;
  canWrite?: boolean;
  canRemove?: boolean;
  adding?: boolean;
  onClose?: () => void;
}) {
  const storage = useTeamStorage(environmentId, teamId, onConnected);
  const listed = storage.listing?.files.map((file) => file.path).join();
  return adding ? (
    <AddTeamDocumentDialog
      environmentId={environmentId}
      teamId={teamId}
      teamName="Alpha"
      storage={storage}
      onClose={onClose}
    />
  ) : (
    <>
      <p data-testid="listed">{listed}</p>
      <TeamDocumentDialog
        environmentId={environmentId}
        teamId={teamId}
        opened={opened}
        canWrite={canWrite}
        canRemove={canRemove}
        storage={storage}
        skillAction={null}
        onClose={onClose}
      />
    </>
  );
}
const dialog = page.getByRole("dialog");
const button = (name: string) => dialog.getByRole("button", { name, exact: true });
/** Test pages have no styles, so the dialog's backdrop covers its controls for a real pointer. */
const press = (name: string) => act(async () => (button(name).element() as HTMLElement).click());
const field = (name: string) => dialog.getByLabelText(name, { exact: true });
const type = (locator: Locator, value: string) =>
  act(async () => {
    const element = locator.element() as HTMLInputElement | HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(
      element,
      value,
    );
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
const sent = (action: TeamStorageCommand["action"]) =>
  mocks.calls.filter((command) => command.action === action);
const startEdit = async (value: string) => {
  await expect.element(button("Edit")).toBeEnabled();
  await press("Edit");
  await type(field("Document text"), value);
};
const expectDraft = async (value: string, { blocked }: { blocked: boolean }) => {
  const text = field("Document text");
  await expect.element(text).toHaveValue(value);
  if (blocked) await expect.element(text).toBeDisabled();
  else await expect.element(text).toBeEnabled();
};

it("lets a reader see who changed a document and read an earlier version", async () => {
  setup();
  mocks.reply["list-versions"] = () => ({
    history: {
      path,
      versions: [
        { id: "2.0", size: 12, change: editor },
        { id: "1.0", size: 13, change: owner },
      ],
    },
  });
  mocks.reply["read-version"] = () => ({
    priorVersion: { path, version: { id: "1.0", size: 13, change: owner }, text: "Earlier text" },
  });
  await using _screen = await render(<View canWrite={false} />);
  await expect.element(dialog).toMatchTextContent("Last changed by Bob Editor");
  expect(button("Edit").query()).toBeNull();
  expect(button("Remove").query()).toBeNull();
  await press("History");
  await expect.element(button("Read version 2.0")).toBeDisabled();
  await press("Read version 1.0");
  await expect.element(dialog.getByLabelText("Earlier version")).toMatchTextContent("Earlier text");
  expect(sent("read-version")).toEqual([
    { action: "read-version", teamId, path, versionId: "1.0" },
  ]);
});

it("can edit and save a formatted document accepted at the publishing body limit", async () => {
  const published: Extract<TeamStorageCommand, { action: "publish" }> = {
    action: "publish",
    teamId,
    recordId: teamId,
    deviceId: teamId,
    kind: "memory",
    title: "Pilot findings",
    project: "Pilot project",
    text: "x".repeat(60_000),
  };
  const isCommand = Schema.is(TeamStorageCommand);
  expect(isCommand(published)).toBe(true);
  const saved = formatTeamNote(published);
  expect(saved.length).toBeGreaterThan(60_000);
  setup({ ...current, text: saved });
  await using _screen = await render(<View />);
  // The list may have been read before the title was, or before it changed.
  await expect.element(dialog.getByRole("heading", { name: "Pilot findings" })).toBeVisible();
  const edited = `${saved}\nReviewed.`;
  await startEdit(edited);
  const text = field("Document text").element() as HTMLTextAreaElement;
  expect(text.maxLength).toBeGreaterThanOrEqual(edited.length);
  await press("Save changes");
  expect(sent("update-file")).toEqual([
    { action: "update-file", teamId, path, etag: current.etag, text: edited },
  ]);
  expect(isCommand(sent("update-file")[0])).toBe(true);
});

it("asks before closing would drop an unsaved edit, and keeps the edit through a conflict", async () => {
  setup();
  const onClose = vi.fn();
  await using _screen = await render(<View onClose={onClose} />);
  await startEdit("My unsaved edit");
  mocks.confirm.mockResolvedValue(false);
  await press("Close");
  await press("Cancel");
  expect(mocks.confirm).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();
  await expectDraft("My unsaved edit", { blocked: false });

  mocks.reply["update-file"] = () =>
    new TeamsError({ code: "conflict", message: "Someone else changed this document." });
  await press("Save changes");
  await expect.element(dialog.getByRole("alert")).toMatchTextContent("Your edits are still here.");
  await expectDraft("My unsaved edit", { blocked: false });
  expect(sent("read-file")).toHaveLength(1);
  mocks.confirm.mockResolvedValue(true);
  mocks.reply["read-file"] = () => ({ document: { ...current, etag: "e3", text: "Newer text" } });
  await press("Open the latest version");
  await expect.element(dialog).toMatchTextContent("Newer text");
  expect(sent("update-file")).toHaveLength(1);
});

it("keeps an unsaved edit while Microsoft is disconnected, signing in, and back", async () => {
  setup();
  onConnected.mockReset();
  using _timers = fakeTimers();
  await using _screen = await render(<View />);
  await startEdit("My unsaved edit");
  mocks.connected = false;
  mocks.reply["update-file"] = () =>
    new TeamsError({ code: "sign_in_required", message: "Reconnect Microsoft to continue." });
  await press("Save changes");
  await expect.element(dialog.getByRole("alert")).toMatchTextContent("Reconnect Microsoft");
  await expectDraft("My unsaved edit", { blocked: true });
  mocks.reply.connect = () => ({ status: "pending", flowId: "flow", userCode: "ABCD" });
  await press("Connect Microsoft");
  await expect.element(dialog).toMatchTextContent("ABCD");
  await expectDraft("My unsaved edit", { blocked: true });
  expect(onConnected).not.toHaveBeenCalled();
  mocks.connected = true;
  await act(() => vi.advanceTimersByTimeAsync(1000));
  await expectDraft("My unsaved edit", { blocked: false });
  expect(sent("poll")).toHaveLength(1);
  // The Teams page rechecks the local copies, which may still say to connect.
  expect(onConnected).toHaveBeenCalledOnce();
  expect(sent("read-file")).toHaveLength(1);
});

it("drops the document and its edit once access to the team has ended", async () => {
  setup();
  await using _screen = await render(<View />);
  await startEdit("My unsaved edit");
  mocks.reply["update-file"] = () =>
    new TeamsError({ code: "not_found", message: "This team isn’t available." });
  await press("Save changes");
  await expect.element(dialog.getByRole("alert")).toMatchTextContent("This team isn’t available.");
  await expect.element(field("Document text")).not.toBeInTheDocument();
  expect(button("Edit").query()).toBeNull();
});

it("removes a document for everyone only after a second choice", async () => {
  setup();
  mocks.reply["list-files"] = () => ({ files: [{ id: "file", path, etag: "e2", size: 12 }] });
  const onClose = vi.fn();
  await using _screen = await render(<View onClose={onClose} />);
  const listed = page.getByTestId("listed");
  await expect.element(listed).toHaveTextContent(path);
  await expect.element(button("Remove")).toBeEnabled();
  await press("Remove");
  expect(sent("delete-file")).toEqual([]);
  // The folder takes seconds to read again, and the removed document mustn't be offered meanwhile.
  mocks.reply["list-files"] = () => new TeamsError({ code: "unavailable", message: "Timed out." });
  await press("Remove for everyone");
  expect(sent("delete-file")).toEqual([{ action: "delete-file", teamId, path, etag: "e2" }]);
  await expect.poll(() => onClose).toHaveBeenCalledOnce();
  await expect.element(listed).toBeEmptyDOMElement();
});

it.each([
  { adding: false, submit: "Save changes", asked: "still saving" },
  { adding: true, submit: "Add to team", asked: "still being added" },
])("closing during $submit says it's $asked", async ({ adding, submit, asked }) => {
  setup();
  const onClose = vi.fn();
  await using _screen = await render(<View adding={adding} onClose={onClose} />);
  if (adding) {
    await type(field("Document title"), "Cutoffs");
    await type(field("Document text"), "January 4");
  } else await startEdit("My edit");
  mocks.reply[adding ? "publish" : "update-file"] = () => new Promise(() => {});
  await press(submit);
  mocks.confirm.mockResolvedValueOnce(false);
  await press("Close");
  expect(mocks.confirm).toHaveBeenLastCalledWith(expect.stringContaining(asked));
  expect(onClose).not.toHaveBeenCalled();
  await press("Close");
  expect(onClose).toHaveBeenCalledOnce();
});

it("adds a document once however often a lost answer is retried, and keeps what was written", async () => {
  setup();
  const onClose = vi.fn();
  await using _screen = await render(<View adding onClose={onClose} />);
  await expect.element(button("Add to team")).toBeDisabled();
  const kind = dialog.getByRole("combobox", { name: "Document type" });
  const choose = async (label: string) => {
    (kind.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("option", { name: label })).toBeVisible();
    await userEvent.keyboard(`${label}{Enter}`);
    await expect.element(kind).toHaveTextContent(label);
  };
  await choose("Skill");
  await type(field("Skill description"), "When closing a month");
  mocks.confirm.mockResolvedValue(false);
  await press("Close");
  expect(mocks.confirm).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  await choose("Note");
  await type(field("Document title"), "Cutoffs");
  await type(field("Document text"), "January 4");
  mocks.reply.publish = () => new TeamsError({ code: "unavailable", message: "Timed out." });
  await press("Add to team");
  await expect.element(dialog.getByRole("alert")).toMatchTextContent("Timed out.");
  await expect.element(field("Document title")).toHaveValue("Cutoffs");
  await expect.element(field("Document text")).toHaveValue("January 4");
  mocks.reply.publish = () => ({ document: current });
  await expect.element(button("Add to team")).toBeEnabled();
  await press("Add to team");
  const [first, second, ...rest] = sent("publish");
  expect(rest).toEqual([]);
  expect(second).toEqual(first);
  await expect.poll(() => onClose).toHaveBeenCalledOnce();
});
