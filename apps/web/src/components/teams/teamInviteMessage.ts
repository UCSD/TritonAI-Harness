const NIGHTLY_RELEASES_URL =
  "https://github.com/UCSD/TritonAI-Harness/releases?q=nightly&expanded=true";

/** Leaves no quotes or brackets, which the desktop app refuses in a mail link. */
const encode = (text: string) =>
  // URLSearchParams would write spaces as "+", which mail apps show as a plus sign.
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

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
  // A pasted tab or line break would make the desktop app refuse the mail link.
  const team = teamName.replace(/[\p{Cc}\s]+/gu, " ");
  const message = [
    `I've invited you to ${team}, a team in TritonAI Harness. To join:`,
    "",
    `1. Install TritonAI Harness Nightly: ${NIGHTLY_RELEASES_URL}`,
    `2. In Harness, choose Teams at the bottom of the sidebar and sign in with ${email}.`,
    "3. Choose Accept on the invitation.",
  ].join("\r\n");
  const text = encode(message);
  const subject = encode(`Join ${team} in TritonAI Harness`);
  // Some mail apps leave the recipient blank unless the "@" is written as is.
  const address = encode(email).replace("%40", "@").replaceAll("%2B", "+");
  return {
    teams: `https://teams.microsoft.com/l/chat/0/0?users=${encode(userPrincipalName)}&message=${text}`,
    mail: `mailto:${address}?subject=${subject}&body=${text}`,
  };
}
