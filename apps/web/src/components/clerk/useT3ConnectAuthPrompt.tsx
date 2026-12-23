import { useCloudAuth } from "../../cloud/cloudAuth";

export function useT3ConnectAuthPrompt() {
  const { openSignIn } = useCloudAuth();
  const openAuthPrompt = () => {
    openSignIn();
  };
  return { openAuthPrompt };
}
