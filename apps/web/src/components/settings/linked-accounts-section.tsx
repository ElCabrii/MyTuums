import { useState, type ReactNode } from "react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Link2 } from "lucide-react";
import { authErrorAtom, authPendingAtom } from "@/atoms/auth";
import { linkProviderAtom, linkedAccountsAtom, unlinkProviderAtom } from "@/atoms/linked-accounts";
import { DiscordIcon } from "@/components/icons/discord-icon";
import { GoogleIcon } from "@/components/icons/google-icon";
import { TwitchIcon } from "@/components/icons/twitch-icon";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { AccountGroup, AccountRow, UnlinkDialog } from "@/components/settings/account-row";
import { GamingAccounts } from "@/components/settings/gaming-accounts";
import { Section } from "@/components/settings/section";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSignInAgain } from "@/hooks/use-sign-in-again";
import { socialProviders, type SocialProvider, type SocialProviderId } from "@/lib/auth-client";
import { localizeAuthError, SESSION_NOT_FRESH } from "@/lib/auth-error-message";
import { rowAction } from "@/lib/row-action";
import { m } from "@/paraglide/messages.js";

const PROVIDER_ICONS = {
  google: <GoogleIcon className="size-5 shrink-0" />,
  discord: <DiscordIcon className="text-muted-foreground size-5 shrink-0" />,
  twitch: <TwitchIcon className="text-muted-foreground size-5 shrink-0" />,
} satisfies Record<SocialProviderId, ReactNode>;

/**
 * Every account from another service, in two groups that must not be confused: the first
 * signs a person in, the second only shows their games on the profile.
 */
export function LinkedAccountsSection() {
  return (
    <Section
      title={m.settings_linked_title()}
      description={m.settings_linked_description()}
      icon={<Link2 className="h-5 w-5" />}
    >
      <div className="space-y-8">
        {socialProviders.length > 0 && <SignInAccounts />}
        <GamingAccounts />
      </div>
    </Section>
  );
}

/** The social providers this account can sign in with. */
export function SignInAccounts() {
  const accounts = useAtomValue(linkedAccountsAtom);

  return (
    <AccountGroup title={m.settings_linked_sign_in_title()}>
      {!accounts.isPending && !accounts.data ? (
        <li>
          <LoadErrorAlert
            className="mt-2 border-transparent"
            message={m.settings_linked_error()}
            query={accounts}
          />
        </li>
      ) : (
        socialProviders.map((provider) => (
          <li key={provider.id}>
            <SignInRow
              provider={provider}
              accountId={accounts.data?.find((a) => a.providerId === provider.id)?.id}
              isLoading={!accounts.data}
              isOnlyMethod={accounts.data?.length === 1}
            />
          </li>
        ))
      )}
      {accounts.isPending && (
        <li role="status" className="sr-only">
          {m.settings_linked_loading()}
        </li>
      )}
    </AccountGroup>
  );
}

function SignInRow({
  provider: { id, label },
  accountId,
  isLoading,
  isOnlyMethod,
}: {
  provider: SocialProvider;
  /** Missing while the provider is not linked. */
  accountId: string | undefined;
  isLoading: boolean;
  /** The account has one sign-in method. The server refuses to unlink it, so the row does not offer to. */
  isOnlyMethod: boolean;
}) {
  const linkProvider = useSetAtom(linkProviderAtom);
  const unlinkProvider = useSetAtom(unlinkProviderAtom);
  const [error, setError] = useAtom(authErrorAtom);
  const isBusy = useAtomValue(authPendingAtom);
  const signInAgain = useSignInAgain();
  const [isUnlinking, setIsUnlinking] = useState(false);
  const nameId = `provider-${id}`;
  const link = rowAction(nameId, "link");
  const unlink = rowAction(nameId, "unlink");

  return (
    <>
      <AccountRow
        icon={PROVIDER_ICONS[id]}
        name={label}
        nameId={nameId}
        detail={accountId && isOnlyMethod ? m.settings_linked_last_method() : undefined}
      >
        {isLoading ? (
          <Skeleton className="h-8 w-16 rounded-full" />
        ) : !accountId ? (
          <Button
            {...link}
            size="sm"
            variant="secondary"
            disabled={isBusy}
            onClick={() => void linkProvider(id)}
          >
            {m.settings_linked_link()}
          </Button>
        ) : (
          !isOnlyMethod && (
            <Button
              {...unlink}
              size="sm"
              variant="ghost"
              disabled={isBusy}
              onClick={() => {
                setError(null);
                setIsUnlinking(true);
              }}
            >
              {m.settings_linked_unlink()}
            </Button>
          )
        )}
      </AccountRow>
      <UnlinkDialog
        name={label}
        body={m.settings_linked_unlink_body({ provider: label })}
        error={
          error && (
            <div role="alert" className="text-destructive space-y-2 text-sm">
              <p>{localizeAuthError(error)}</p>
              {error === SESSION_NOT_FRESH && (
                <Button variant="outline" size="sm" onClick={() => void signInAgain()}>
                  {m.sessions_reauth()}
                </Button>
              )}
            </div>
          )
        }
        isOpen={isUnlinking && accountId !== undefined}
        isPending={isBusy}
        onClose={() => setIsUnlinking(false)}
        onConfirm={() => {
          if (accountId) void unlinkProvider({ accountId });
        }}
        focusIds={[unlink.id, link.id]}
      />
    </>
  );
}
