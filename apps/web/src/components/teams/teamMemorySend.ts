import type { EnvironmentId } from "@t3tools/contracts";
import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { composerDraftContentChanged } from "../chat/composerSend.logic";
import { draftTeamMemoryAccountRevision, draftTeamReferenceIds } from "./teamMemoryDrafts";

/**
 * Checks the team references in the text being sent. The answer is stale once the draft or the
 * campus account changed. Switching threads does not matter: a send finishes for the thread it
 * started in.
 */
export async function verifyTeamMemorySend(input: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  /** Can differ from the draft, which never holds a dictation finished after leaving the thread. */
  readonly prompt: string;
  readonly verify: (references: readonly string[]) => Promise<string | null>;
}): Promise<
  | { readonly status: "ready" }
  | { readonly status: "stale" }
  | { readonly status: "denied"; readonly problem: string }
> {
  const read = () => ({
    accountRevision: draftTeamMemoryAccountRevision(input.environmentId),
    references: draftTeamReferenceIds(input.draftTarget, input.prompt).toSorted(),
    draft: useComposerDraftStore.getState().getComposerDraft(input.draftTarget),
  });
  const before = read();
  const problem = await input.verify(before.references);
  const after = read();
  if (
    before.accountRevision !== after.accountRevision ||
    before.references.join("\n") !== after.references.join("\n") ||
    composerDraftContentChanged(before.draft, after.draft)
  )
    return { status: "stale" };
  return problem === null ? { status: "ready" } : { status: "denied", problem };
}
