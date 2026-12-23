import { useCloudAuth } from "../../cloud/cloudAuth";

export function useClerkLoadFailed() {
  return useCloudAuth().loadFailed;
}

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
