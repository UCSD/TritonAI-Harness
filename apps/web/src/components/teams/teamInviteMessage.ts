const NIGHTLY_RELEASES_URL =
  "https://github.com/UCSD/TritonAI-Harness/releases?q=nightly&expanded=true";

/**
 * Links that open a filled-in message about an invitation, for the owner to check and send. They
 * leave out the invitation code: the invitee accepts by signing in, and messages get forwarded.
 */
export function inviteMessageLinks({
  teamName,
  email,
  userPrincipalName,
}: {
  teamName: string;
  /** The invited address, which the invitee has to sign in with. */
  email: string;
  /** Microsoft Teams finds people by this name, which can differ from their address. */
  userPrincipalName: string;
}) {
  const message = [
    `I've invited you to the ${teamName} team in TritonAI Harness. To join:`,
    "",
    `1. Install TritonAI Harness Nightly: ${NIGHTLY_RELEASES_URL}`,
    `2. In Harness, choose Teams at the bottom of the sidebar and sign in with ${email}.`,
    "3. Choose Accept on the invitation.",
  ].join("\r\n");
  // URLSearchParams writes spaces as "+", which mail apps show as a plus sign.
  const text = encodeURIComponent(message);
  const subject = encodeURIComponent(`Join the ${teamName} team in TritonAI Harness`);
  return {
    teams: `https://teams.microsoft.com/l/chat/0/0?users=${encodeURIComponent(userPrincipalName)}&message=${text}`,
    mail: `mailto:${encodeURIComponent(email)}?subject=${subject}&body=${text}`,
  };
}
