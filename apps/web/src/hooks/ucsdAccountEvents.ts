import type { EnvironmentId } from "@t3tools/contracts";

const ACCOUNT_CHANGED_EVENT = "tritonai-account-changed";
const ACCOUNT_LOGIN_STATE_EVENT = "tritonai-account-login-state-changed";
type AccountChange = { readonly environmentId: EnvironmentId };
type AccountLoginStateChange = {
  readonly environmentId: EnvironmentId;
  readonly source: string;
};

export function emitUcsdAccountChanged(environmentId: EnvironmentId): void {
  window.dispatchEvent(
    new CustomEvent<AccountChange>(ACCOUNT_CHANGED_EVENT, { detail: { environmentId } }),
  );
}

export function onUcsdAccountChanged(
  environmentId: EnvironmentId | null,
  listener: () => void,
): () => void {
  const handler = (event: Event) => {
    if ((event as CustomEvent<AccountChange>).detail?.environmentId === environmentId) listener();
  };
  window.addEventListener(ACCOUNT_CHANGED_EVENT, handler);
  return () => window.removeEventListener(ACCOUNT_CHANGED_EVENT, handler);
}

export function emitUcsdAccountLoginStateChanged(
  environmentId: EnvironmentId,
  source: string,
): void {
  window.dispatchEvent(
    new CustomEvent<AccountLoginStateChange>(ACCOUNT_LOGIN_STATE_EVENT, {
      detail: { environmentId, source },
    }),
  );
}

export function onUcsdAccountLoginStateChanged(
  environmentId: EnvironmentId | null,
  source: string,
  listener: () => void,
): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<AccountLoginStateChange>).detail;
    if (detail?.environmentId === environmentId && detail.source !== source) listener();
  };
  window.addEventListener(ACCOUNT_LOGIN_STATE_EVENT, handler);
  return () => window.removeEventListener(ACCOUNT_LOGIN_STATE_EVENT, handler);
}
