import "~/index.css";
import { CredentialError, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { SavedCredentials } from "./SavedCredentials";

const manage = vi.hoisted(() => vi.fn());

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => manage) as never,
}));

const environmentId = EnvironmentId.make("local");
const entry = { id: "reports", revision: "original", name: "Reports" };
const failure = (message: string) => ({
  _tag: "Failure",
  cause: Cause.fail(new CredentialError({ message })),
});

it("reloads a committed edit after cleanup fails and uses the new revision", async () => {
  const updated = { ...entry, name: "New reports", revision: "replacement" };
  manage
    .mockReset()
    .mockResolvedValueOnce({ _tag: "Success", value: [entry] })
    .mockResolvedValueOnce(failure("Cleanup pending"))
    .mockResolvedValue({ _tag: "Success", value: [updated] });

  using _permission = vi
    .spyOn(serverEnvironment.manageCredentials, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  await using screen = await render(
    <SavedCredentials environmentId={environmentId} projectScoped={false} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  await userEvent.fill(page.getByLabelText("Name", { exact: true }), updated.name);
  await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Cleanup pending");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(screen.getByText(updated.name)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Revoke approvals" }));
  expect(manage).toHaveBeenLastCalledWith({
    environmentId,
    input: { action: "revoke", id: entry.id, revision: updated.revision },
  });
});

it("preserves the masked draft if validation rejected the edit", async () => {
  manage
    .mockReset()
    .mockResolvedValueOnce({ _tag: "Success", value: [entry] })
    .mockResolvedValueOnce(failure("Choose a unique secret name."))
    .mockResolvedValue({ _tag: "Success", value: [entry] });
  using _permission = vi
    .spyOn(serverEnvironment.manageCredentials, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  await using screen = await render(
    <SavedCredentials environmentId={environmentId} projectScoped={false} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  const input = page.getByLabelText("Replace secret");
  await userEvent.fill(input, "synthetic-replacement");
  await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
  await expect.element(page.getByRole("alert")).toHaveTextContent("Choose a unique secret name.");
  await expect.element(input).toHaveAttribute("type", "password");
  await expect.element(input).toHaveValue("synthetic-replacement");
});
