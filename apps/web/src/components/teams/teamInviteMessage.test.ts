import { expect, it } from "vite-plus/test";
import { inviteMessageLinks } from "./teamInviteMessage";

it("fills in both messages, whatever the team is called", () => {
  const links = inviteMessageLinks({
    teamName: "R&D + Ops? #1",
    email: "dan@ucsd.edu",
    userPrincipalName: "dsmith@ucsd.edu",
  });
  const teams = new URL(links.teams);
  const mail = new URL(links.mail);
  const message = teams.searchParams.get("message");
  expect(teams.origin + teams.pathname).toBe("https://teams.microsoft.com/l/chat/0/0");
  expect(teams.searchParams.get("users")).toBe("dsmith@ucsd.edu");
  expect(message).toContain("the R&D + Ops? #1 team");
  expect(message).toContain("sign in with dan@ucsd.edu.");
  expect(decodeURIComponent(mail.pathname)).toBe("dan@ucsd.edu");
  expect([...mail.searchParams]).toEqual([
    ["subject", "Join the R&D + Ops? #1 team in TritonAI Harness"],
    ["body", message],
  ]);
  // Mail apps show "+" as a plus sign, not a space.
  expect(links.mail).not.toContain("+");
});
