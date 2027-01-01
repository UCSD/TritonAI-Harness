import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  inheritDraftTeamReferences,
  reconcileDraftTeamMemoryAccount,
  useDraftTeamMemoryStore,
} from "./teamMemoryDrafts";
import { verifyTeamMemorySend } from "./teamMemorySend";

const environmentId = EnvironmentId.make("verification-environment");
const draftTarget = scopeThreadRef(environmentId, ThreadId.make("thread"));
const prompt = "A team note remains in this draft";
const pendingCheck = () => {
  let resolve: (problem: string | null) => void = () => {
    throw new Error("Check was not started");
  };
  const promise = new Promise<string | null>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
};
const start = (response: Promise<string | null>, sent = prompt) => {
  const verify = vi.fn(() => response);
  return {
    verify,
    checked: verifyTeamMemorySend({ environmentId, draftTarget, prompt: sent, verify }),
  };
};

beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useDraftTeamMemoryStore.setState({ entries: [], inheritedReferences: {}, problems: {} });
  useComposerDraftStore.getState().setPrompt(draftTarget, prompt);
  inheritDraftTeamReferences(draftTarget, ["reference"]);
  reconcileDraftTeamMemoryAccount(environmentId, "campus:alice");
});

it("continues after the send-triggered render clones default draft state", async () => {
  const response = pendingCheck();
  const { checked, verify } = start(response.promise);
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftTarget, prompt);
  store.setFiles(draftTarget, []);
  store.setModelSelection(draftTarget, {
    instanceId: ProviderInstanceId.make("codex"),
    model: "test-model",
  });
  reconcileDraftTeamMemoryAccount(environmentId, "campus:alice");
  response.resolve(null);
  expect(await checked).toEqual({ status: "ready" });
  expect(verify).toHaveBeenCalledWith(["reference"]);
});

it("returns the access problem after ordinary render churn instead of silently dropping it", async () => {
  const response = pendingCheck();
  const { checked } = start(response.promise);
  useComposerDraftStore.getState().setPrompt(draftTarget, prompt);
  response.resolve("Team unavailable");
  expect(await checked).toEqual({ status: "denied", problem: "Team unavailable" });
});

it("checks a dictation that finished outside the draft", async () => {
  const response = pendingCheck();
  const { checked, verify } = start(response.promise, `${prompt}, then a dictated question`);
  response.resolve(null);
  expect(await checked).toEqual({ status: "ready" });
  expect(verify).toHaveBeenCalledWith(["reference"]);
});

it.each([
  {
    name: "prompt edit",
    change: () => useComposerDraftStore.getState().setPrompt(draftTarget, "Edited while checking"),
  },
  {
    name: "another team reference",
    change: () => inheritDraftTeamReferences(draftTarget, ["different-reference"]),
  },
  {
    name: "account switch away and back",
    change: () => {
      reconcileDraftTeamMemoryAccount(environmentId, "campus:bob");
      reconcileDraftTeamMemoryAccount(environmentId, "campus:alice");
    },
  },
  {
    name: "new attachment",
    change: () =>
      useComposerDraftStore.getState().setFiles(draftTarget, [
        {
          type: "file",
          id: "new-file",
          name: "new.txt",
          mimeType: "text/plain",
          sizeBytes: 12,
          file: null,
        },
      ]),
  },
])("discards a stale answer after $name", async ({ change }) => {
  const response = pendingCheck();
  const { checked } = start(response.promise);
  change();
  response.resolve(null);
  expect(await checked).toEqual({ status: "stale" });
});
