import {
  EnvironmentId,
  formatTeamContext,
  formatTeamNote,
  ProjectId,
  type TeamProjectCommand,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";

const mocks = vi.hoisted(() => ({
  startThread: vi.fn(),
  answer: (_command: TeamProjectCommand): unknown => null,
}));
vi.mock("../../hooks/useHandleNewThread", () => ({
  useNewThreadHandler: () => mocks.startThread,
}));
vi.mock("../../hooks/useUcsdAccount", () => ({
  useUcsdAccount: () => ({
    account: { status: "signed-in", profile: { issuer: "campus", subject: "alice" } },
  }),
}));
vi.mock("./useTeamsEnabled", () => ({ useTeamsEnabled: () => true }));
vi.mock("./TeamProjects", () => ({
  useTeamProjectRequest: () => ({
    run: async (command: TeamProjectCommand) => mocks.answer(command),
    busy: false,
    error: null,
  }),
}));

import { reconcileDraftTeamMemoryAccount, useDraftTeamMemoryStore } from "./teamMemoryDrafts";
import { UseTeamSkillDialog } from "./ThreadTeamDialogs";

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("project");
const path = `Skills/${"a".repeat(43)}/device/skill.md`;
const text = formatTeamNote({
  title: "Reconcile",
  description: "Month end",
  project: "",
  text: "Compare the statement with the ledger.",
});
const block = formatTeamContext({ kind: "skill", teamName: "Alpha", path, text });

function setup() {
  useDraftTeamMemoryStore.setState({ entries: [] });
  reconcileDraftTeamMemoryAccount(environmentId, "campus:alice");
  mocks.startThread.mockReset();
  mocks.answer = ({ action }) => {
    const document = { path, etag: "e1", text };
    return {
      projects: [{ projectId, projectTitle: "Alpha", teamId: "team", teamName: "Alpha" }],
      storage: { status: "connected", document },
      ...(action === "skill-attach"
        ? { reference: { id: "ref", kind: "skill", projectId, teamName: "Alpha", path, block } }
        : {}),
    };
  };
}

it.each([
  { account: "campus:alice", draft: "adds", prompt: `Typed already\n\n${block}\n\n`, entries: 1 },
  { account: null, draft: "doesn't add", prompt: "Typed already", entries: 0 },
])(
  "$draft the skill when the account is $account once the new thread has opened",
  async ({ account, prompt, entries }) => {
    setup();
    const draftId = DraftId.make(`draft-${entries}`);
    let opened: (draft: { draftId: DraftId }) => void = () => {};
    mocks.startThread.mockReturnValue(new Promise((resolve) => (opened = resolve)));
    await using _screen = await render(
      <UseTeamSkillDialog
        environmentId={environmentId}
        projectId={projectId}
        path={path}
        onClose={() => {}}
      />,
    );
    const use = page.getByRole("button", { name: "Use in a new thread" });
    await expect.element(use).toBeEnabled();
    await act(async () => (use.element() as HTMLElement).click());
    await expect.poll(() => mocks.startThread).toHaveBeenCalledOnce();
    useComposerDraftStore.getState().setPrompt(draftId, "Typed already");
    reconcileDraftTeamMemoryAccount(environmentId, account);
    await act(async () => opened({ draftId }));
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(prompt);
    expect(useDraftTeamMemoryStore.getState().entries).toHaveLength(entries);
  },
);
