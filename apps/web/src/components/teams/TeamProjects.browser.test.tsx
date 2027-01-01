import { act, render as renderComponent, type Screen } from "../../../test/render";
import { useState } from "react";
import { EnvironmentId, ProjectId, type TeamProjectCommand } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  calls: [] as TeamProjectCommand[],
  held: null as Promise<void> | null,
}));
vi.mock("../../state/use-atom-command", () => {
  const request = async ({ input }: { input: TeamProjectCommand }) => {
    mocks.calls.push(input);
    await mocks.held;
    return {
      _tag: "Success",
      value: {
        projects: [{ projectId: "p-1", projectTitle: "Linked", sharingSince: "2026-10-01" }],
      },
    };
  };
  return { useAtomCommand: () => request };
});
vi.mock("../../state/server", () => ({ serverEnvironment: { teamProjects: "teamProjects" } }));
vi.mock("../../state/entities", () => ({
  useProjects: () => [
    { id: "p-2", environmentId: "env", title: "Grant reports" },
    { id: "p-3", environmentId: "env", title: "Office procedures" },
  ],
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: { createNew: "create-new" } }));

import { LinkedProjects, LinkProjectDialog, useTeamProjectLinks } from "./TeamProjects";

let view: Screen | null = null;
let container: HTMLElement;

async function mount(ui: import("react").ReactNode) {
  if (view) await view.rerender(ui);
  else view = await renderComponent(ui, { router: false });
  container = view.container;
  return view;
}

function setup() {
  view = null;
  mocks.calls = [];
  mocks.held = null;
}

/** A parent that refreshes its own state whenever links are reported, as the Teams page does. */
function Parent() {
  const [notices, setNotices] = useState(0);
  const [linking, setLinking] = useState(false);
  const environmentId = EnvironmentId.make("env");
  const projects = useTeamProjectLinks(environmentId, "team", () =>
    setNotices((count) => count + 1),
  );
  return (
    <div data-notices={notices}>
      <LinkedProjects teamId="team" projects={projects} onLink={() => setLinking(true)} />
      {linking ? (
        <LinkProjectDialog
          environmentId={environmentId}
          teamId="team"
          teamName="Alpha"
          initialProjectId={null}
          projects={projects}
          onClose={() => setLinking(false)}
        />
      ) : null}
    </div>
  );
}

const dialog = page.getByRole("dialog");
const acknowledgement = dialog.getByRole("checkbox");
const submit = dialog.getByRole("button", { name: "Link and share new summaries" });
/** Test pages have no styles, so the dialog's backdrop covers its controls for a real pointer. */
const press = (locator: Locator) => act(async () => (locator.element() as HTMLElement).click());
const openLinkDialog = () => press(page.getByRole("button", { name: "Link another project" }));
const choose = async (title: string) => {
  const select = dialog.getByRole("combobox", { name: "Harness project to link" });
  (select.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("option", { name: title })).toBeVisible();
  await userEvent.keyboard(`${title.slice(0, 3)}{Enter}`);
  await expect.element(select).toHaveTextContent(title);
};

it("loads a team's projects once, however the parent reacts to the links it reports", async () => {
  setup();
  await using _screen = await mount(<Parent />);
  for (let settle = 0; settle < 5; settle++) await act(async () => {});
  expect(mocks.calls).toEqual([{ action: "list", teamId: "team" }]);
  expect(container.querySelector("[data-notices]")?.getAttribute("data-notices")).toBe("1");
  expect(container.textContent).toContain("Linked");
});

it("requires acknowledgement of automatic sharing before linking a project", async () => {
  setup();
  await using _screen = await mount(<Parent />);
  await openLinkDialog();
  await choose("Grant reports");
  expect(dialog.element().textContent).toContain("summarized each day for everyone in Alpha");
  await expect.element(submit).toBeDisabled();
  // A direct form submit also cannot skip the acknowledgement.
  await act(async () => {
    submit
      .element()
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(mocks.calls.some((command) => command.action === "bind")).toBe(false);
  await press(acknowledgement);
  await expect.element(submit).toBeEnabled();
  await press(submit);
  expect(mocks.calls).toContainEqual({ action: "bind", teamId: "team", projectId: "p-2" });
  await expect.element(dialog).not.toBeInTheDocument();
});

it("requires a fresh acknowledgement when the selected project changes", async () => {
  setup();
  await using _screen = await mount(<Parent />);
  await openLinkDialog();
  await choose("Grant reports");
  await press(acknowledgement);
  await expect.element(acknowledgement).toBeChecked();
  await choose("Office procedures");
  await expect.element(acknowledgement).not.toBeChecked();
  await expect.element(submit).toBeDisabled();
});

it("tells the sidebar about a link that finished after its view closed", async () => {
  setup();
  using stack = new DisposableStack();
  const changed = vi.fn();
  window.addEventListener("t3code:team-projects-changed", changed);
  stack.defer(() => window.removeEventListener("t3code:team-projects-changed", changed));
  const linkProject = { action: "bind", teamId: "team", projectId: ProjectId.make("p-2") } as const;
  function Linker() {
    const { apply } = useTeamProjectLinks(EnvironmentId.make("env"), "team");
    return <button onClick={() => void apply(linkProject)}>Link</button>;
  }
  await using screen = await mount(<Linker />);
  const { promise, resolve } = Promise.withResolvers<void>();
  mocks.held = promise;
  await act(async () => container.querySelector("button")!.click());
  expect(mocks.calls.at(-1)).toEqual(linkProject);
  await screen.unmount();
  expect(changed).not.toHaveBeenCalled();
  resolve();
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
});
