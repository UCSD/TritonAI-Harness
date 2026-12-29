import { act, render as renderComponent, type Screen } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";
import type { useUcsdAccount } from "../../hooks/useUcsdAccount";
import { SidebarAccount } from "./SidebarAccount";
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
}
const account = (configured: boolean, error: string | null = null) =>
  ({
    account: { configured, status: "signed-out" },
    busy: false,
    error,
    controller: { signIn: vi.fn() },
    canSignIn: true,
    canSignOut: true,
  }) as unknown as ReturnType<typeof useUcsdAccount>;
it("hides an unconfigured campus account footer", async () => {
  setup();
  await using _screen = await mount(<SidebarAccount {...account(false)} teamsEnabled />);
  expect(container.textContent).toBe("");
});
it("keeps a connection error visible when account availability could not be checked", async () => {
  setup();
  await using _screen = await mount(
    <SidebarAccount {...account(false, "Connection unavailable")} teamsEnabled />,
  );
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Connection unavailable");
});
it("hides the campus account while Teams is off, signed out or signed in", async () => {
  setup();
  const signedOut = account(true);
  await using _screen = await mount(<SidebarAccount {...signedOut} teamsEnabled={false} />);
  expect(container.textContent).toBe("");
  const signedIn = {
    ...signedOut,
    account: { configured: true, status: "signed-in", profile: { displayName: "Test Person" } },
  } as unknown as ReturnType<typeof useUcsdAccount>;
  await mount(<SidebarAccount {...signedIn} teamsEnabled={false} />);
  expect(container.textContent).toBe("");
  await mount(<SidebarAccount {...signedIn} teamsEnabled />);
  expect(container.textContent).toContain("Test Person");
});
it("offers sign-in for a configured campus account", async () => {
  setup();
  const props = account(true);
  await using _screen = await mount(<SidebarAccount {...props} teamsEnabled />);
  const button = container.querySelector("button")!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(props.controller.signIn).toHaveBeenCalledOnce();
});
it("disables pending sign-in cancel when sign-out is unavailable", async () => {
  setup();
  const props = {
    ...account(true),
    account: { configured: true, status: "pending", userCode: "ABCD1234" },
    canSignOut: false,
  } as unknown as ReturnType<typeof useUcsdAccount>;
  await using _screen = await mount(<SidebarAccount {...props} teamsEnabled />);
  const cancel = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Cancel",
  )!;
  expect(cancel.disabled).toBe(true);
});
