// @effect-diagnostics cryptoRandomUUID:off - Browser-generated device ID, outside an Effect runtime.
const KEY = "tritonai-team-document-device";

/** Names the folder this browser's own team documents go in, so two devices never share a file. */
export function teamDocumentDeviceId() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(saved)) return saved;
    const next = crypto.randomUUID();
    localStorage.setItem(KEY, next);
    return next;
  } catch {
    return crypto.randomUUID();
  }
}
