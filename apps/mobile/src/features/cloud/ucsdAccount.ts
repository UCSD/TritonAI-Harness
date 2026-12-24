import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { Platform } from "react-native";

import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { createUcsdAccountClient } from "./ucsdAccountClient";

const STORAGE_KEY = "t3code.cloud.ucsd-account";
// Readable while locked, for background relay work, and never restored onto another device.
const STORAGE_OPTIONS = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
} satisfies SecureStore.SecureStoreOptions;

export function createDeviceUcsdAccountClient(serviceUrl: string) {
  return createUcsdAccountClient({
    serviceUrl,
    fetch: (input, init) => fetch(input, init),
    storage: {
      read: async () => {
        await whenProtectedDataAvailable();
        return SecureStore.getItemAsync(STORAGE_KEY, STORAGE_OPTIONS);
      },
      write: (value) => SecureStore.setItemAsync(STORAGE_KEY, value, STORAGE_OPTIONS),
      remove: () => SecureStore.deleteItemAsync(STORAGE_KEY, STORAGE_OPTIONS),
    },
    randomBytes: Crypto.getRandomBytes,
    sha256: async (data) =>
      new Uint8Array(
        await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, new Uint8Array(data)),
      ),
    openBrowser: async (url) => {
      await WebBrowser.openBrowserAsync(url);
    },
    closeBrowser: () => {
      // Android's browser tab is its own task, which an app cannot close.
      if (Platform.OS === "ios") {
        void Promise.resolve(WebBrowser.dismissBrowser()).catch(() => undefined);
      }
    },
    nowMillis: Date.now,
    schedule: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
  });
}
