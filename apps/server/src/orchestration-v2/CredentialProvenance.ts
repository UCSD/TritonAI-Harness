// A symbol survives server-side command copies, but cannot be supplied by an RPC client.
// Only the accepted message carries the resulting provenance, including its claimed attachments.
export const credentialManagerSubmission = Symbol("credentialManagerSubmission");

export function credentialProvenance(command: object) {
  return credentialManagerSubmission in command && command[credentialManagerSubmission] === true
    ? { submittedByCredentialManager: true as const }
    : {};
}
