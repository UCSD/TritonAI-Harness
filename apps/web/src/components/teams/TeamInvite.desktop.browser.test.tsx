import { render } from "../../../test/render";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({ openExternal: vi.fn(async (_url: string) => {}) }));
vi.mock(import("../../env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({ shell: { openExternal: mocks.openExternal } }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({
    _tag: "Success",
    value: { status: "connected", invitee: { email: "dan@ucsd.edu", status: "off" } },
  }),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { teamStorage: "teamStorage" } }));

import { toastManager } from "../ui/toast";
import { TeamInvite } from "./TeamPeople";

it("hands the email to the mail app, and says so when none opens", async () => {
  const addToast = vi.spyOn(toastManager, "add");
  await using _screen = await render(
    <TeamInvite
      environmentId={EnvironmentId.make("env")}
      profile={{
        issuer: "https://campus.example.test",
        subject: "alice",
        email: "alice@ucsd.edu",
        displayName: "Alice",
      }}
      team={{
        id: "11111111-2222-4333-8444-555555555555",
        reference: "TEAM-ALPHA",
        name: "Alpha",
        role: "owner",
        canManage: true,
        state: "ready",
        revision: 1,
        members: [],
        invitations: [],
        storage: null,
      }}
      ready
      error={null}
      invitationCode={null}
      run={async () => true}
    />,
    { router: false },
  );
  await page.getByRole("textbox", { name: "Invite a UCSD account" }).fill("dan@ucsd.edu");
  await page.getByRole("button", { name: "Check address" }).click();
  await page.getByRole("button", { name: "Create unconfirmed invitation" }).click();
  const email = page.getByRole("link", { name: "Email" });
  await email.click();
  const href = email.element().getAttribute("href");
  expect(href).toMatch(/^mailto:dan@ucsd\.edu\?subject=/u);
  expect(mocks.openExternal.mock.calls).toEqual([[href]]);
  expect(addToast).not.toHaveBeenCalled();

  mocks.openExternal.mockRejectedValueOnce(new Error("Unable to open link."));
  await email.click();
  await expect.poll(() => addToast.mock.calls[0]?.[0].title).toBe("Could not open your mail app");
});
