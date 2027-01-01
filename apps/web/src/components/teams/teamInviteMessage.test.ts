import { expect, it } from "vite-plus/test";
import { inviteMessageLinks } from "./teamInviteMessage";

it("fills in both messages, whatever the team is called", () => {
  const links = inviteMessageLinks({
    teamName: 'R&D,\t"Ops"? (1)',
    email: "dan.o'neil+work@ucsd.edu",
    userPrincipalName: "dsmith@ucsd.edu",
  });
  const teams = new URL(links.teams);
  const mail = new URL(links.mail);
  const message = teams.searchParams.get("message");
  expect(teams.origin + teams.pathname).toBe("https://teams.microsoft.com/l/chat/0/0");
  expect(teams.searchParams.get("users")).toBe("dsmith@ucsd.edu");
  expect(message).toContain('invited you to R&D, "Ops"? (1), a team');
  expect(message).toContain("sign in with dan.o'neil+work@ucsd.edu.");
  expect([...mail.searchParams]).toEqual([
    ["subject", 'Join R&D, "Ops"? (1) in TritonAI Harness'],
    ["body", message],
  ]);
  // The desktop app opens exactly this form: see the mail draft test in ElectronShell.test.ts.
  expect(links.mail).toMatch(
    /^mailto:dan\.o%27neil\+work@ucsd\.edu\?subject=Join%20R%26D%2C%20%22Ops%22%3F%20%281%29%20in%20TritonAI%20Harness&body=(?:[\w.~-]|%[0-9A-F]{2})+$/,
  );
});
