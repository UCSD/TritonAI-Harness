import { useNavigation } from "@react-navigation/native";
import { TRITONAI_CONNECT_NAME } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { type CloudAuth, useCloudAuth } from "./cloudAuth";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

export function UcsdAccountRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const auth = useCloudAuth();
  const signedOut = auth.isLoaded && auth.profile === null;
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(auth.profile !== null);
  if (auth.profile !== null && !hasBeenSignedIn) setHasBeenSignedIn(true);
  // An expired sign-in stays here to say so; only signing out leaves.
  const leaves = hasBeenSignedIn && signedOut && auth.error === null && !auth.isSigningIn;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when the account store reports a sign-out, as the Clerk account screen does
  useEffect(() => {
    if (leaves) navigation.goBack();
  }, [leaves, navigation]);

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar title={gt("TritonAI Account")} onClose={() => navigation.goBack()} />
      {auth.isSignedIn && auth.profile ? (
        <T3ConnectProfilePage header={<AccountSummary auth={auth} profile={auth.profile} />} />
      ) : (
        <AccountPage>
          {auth.profile ? (
            <AccountSummary auth={auth} profile={auth.profile} />
          ) : auth.isSigningIn ? (
            <PendingSignIn auth={auth} />
          ) : (
            <SignInPrompt auth={auth} />
          )}
        </AccountPage>
      )}
    </View>
  );
}

function AccountPage(props: { readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      {props.children}
    </ScrollView>
  );
}

function SignInPrompt({ auth }: { readonly auth: CloudAuth }) {
  const gt = useGT();
  return (
    <View className="gap-5 px-5 pt-5">
      <Text className="text-base text-foreground-muted">
        {gt("Sign in to reach every machine linked to your account through {product}.", {
          product: TRITONAI_CONNECT_NAME,
        })}
      </Text>
      {auth.error ? <ErrorBanner message={auth.error} /> : null}
      <Button
        label={gt("Sign in with UC San Diego")}
        tone="primary"
        fullWidth
        // A saved sign-in that could not be read is retried by the same button.
        loading={!auth.isLoaded && auth.error === null}
        onPress={() => void auth.signIn()}
      />
    </View>
  );
}

function PendingSignIn({ auth }: { readonly auth: CloudAuth }) {
  const gt = useGT();
  const code = auth.pendingUserCode;
  return (
    <View className="gap-5 px-5 pt-5">
      <View className="flex-row items-center gap-3">
        <AppActivityIndicator colorClassName="accent-foreground-muted" size="small" />
        <Text className="flex-1 text-base text-foreground">
          <T>Waiting for UC San Diego sign-in…</T>
        </Text>
      </View>
      {code ? (
        <View className="items-center gap-2 rounded-[24px] bg-grouped-card p-5">
          <Text
            selectable
            // Read out letter by letter, since it is compared with the one in the browser.
            accessibilityLabel={code.split("").join(" ")}
            className="text-3xl font-t3-bold tracking-widest text-foreground"
          >
            {code}
          </Text>
          <Text className="text-center text-sm text-foreground-muted">
            <T>Continue only if the sign-in page shows this same code.</T>
          </Text>
        </View>
      ) : null}
      {auth.error ? <ErrorBanner message={auth.error} /> : null}
      <Button
        label={gt("Reopen browser")}
        tone="primary"
        fullWidth
        disabled={code === null}
        onPress={() => void auth.reopenBrowser()}
      />
      <Button label={gt("Cancel")} fullWidth onPress={() => void auth.cancelSignIn()} />
    </View>
  );
}

function AccountSummary({
  auth,
  profile,
}: {
  readonly auth: CloudAuth;
  readonly profile: NonNullable<CloudAuth["profile"]>;
}) {
  const gt = useGT();
  const [isSigningOut, setIsSigningOut] = useState(false);
  const signOut = () => {
    setIsSigningOut(true);
    void auth.signOut().finally(() => setIsSigningOut(false));
  };
  return (
    <View className="gap-5 px-5 pt-5">
      <View className="gap-1 rounded-[24px] bg-grouped-card p-5">
        <Text className="text-lg font-t3-bold text-foreground">
          {profile.displayName || gt("UC San Diego account")}
        </Text>
        {profile.email ? (
          <Text selectable className="text-sm text-foreground-muted">
            {profile.email}
          </Text>
        ) : null}
      </View>
      {auth.error ? <ErrorBanner message={auth.error} /> : null}
      <Button
        label={gt("Sign out")}
        tone="danger"
        fullWidth
        loading={isSigningOut}
        onPress={signOut}
      />
    </View>
  );
}
