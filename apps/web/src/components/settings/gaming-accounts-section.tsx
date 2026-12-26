import { useEffect, useId, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Gamepad2, Loader2, RefreshCw } from "lucide-react";
import { GAMING_LINKS_PER_PROVIDER } from "@my-tuums/api/constants";
import {
  myGamingAccountsAtom,
  refreshGamingAccountAtom,
  removeGamingAccountAtom,
  startGamingLinkAtom,
  updateGamingAccountAtom,
  userGamingAtomFamily,
  type GamingAccount,
} from "@/atoms/gaming";
import { viewerHandleAtom } from "@/atoms/session";
import { InfoTip } from "@/components/info-tip";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { RiotGames } from "@/components/riot-account-card";
import { RiotDisclaimer } from "@/components/riot-disclaimer";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { SegmentedControl, SegmentedControlItem } from "@/components/segmented-control";
import { Section } from "@/components/settings/section";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { localizeApiError } from "@/lib/api-error-message";
import { localizeGamingError, refreshCooldownSeconds } from "@/lib/gaming-error";
import { PROVIDER_NAMES, type GamingProvider } from "@/lib/gaming-providers";
import { lostToError } from "@/lib/load-error";
import { m } from "@/paraglide/messages.js";

/** What each provider's data is and where it goes, so none of these sentences is shared. */
const PROVIDER_TEXTS = {
  steam: {
    link: () => m.settings_gaming_link_body(),
    consent: () => m.settings_gaming_consent(),
    unlink: () => m.settings_gaming_unlink_body(),
  },
  riot: {
    link: () => m.settings_gaming_link_body_riot(),
    consent: () => m.settings_gaming_consent_riot(),
    unlink: () => m.settings_gaming_unlink_body_riot(),
  },
} satisfies Record<GamingProvider, Record<"link" | "consent" | "unlink", () => string>>;

/** The parts of this card: a fill and no border, because the card has one. */
const PART = "bg-background rounded-2xl p-4";

const VISIBILITIES = [
  ["only_me", () => m.settings_gaming_visibility_only_me()],
  ["followers", () => m.settings_gaming_visibility_followers()],
  ["everyone", () => m.settings_gaming_visibility_everyone()],
] satisfies [GamingAccount["visibility"], () => string][];

/** The settings card for the gaming accounts shown on the profile; none of them can sign in. */
export function GamingAccountsSection() {
  const accounts = useAtomValue(myGamingAccountsAtom);
  const items = accounts.data?.items ?? [];

  return (
    <Section
      title={m.settings_gaming_title()}
      description={m.settings_gaming_description()}
      icon={<Gamepad2 className="h-5 w-5" />}
    >
      {accounts.isPending ? (
        <p className="text-muted-foreground text-xs">{m.settings_gaming_loading()}</p>
      ) : !accounts.data || (accounts.isError && lostToError(accounts)) ? (
        <LoadErrorAlert
          message={localizeApiError(accounts.error, m.settings_gaming_error())}
          query={accounts}
        />
      ) : (
        <>
          {accounts.isError && (
            <LoadErrorAlert
              message={localizeApiError(accounts.error, m.settings_gaming_error())}
              query={accounts}
            />
          )}
          {items.length > 0 && (
            <ul className="space-y-3">
              {items.map((account) => (
                <GamingAccountRow key={account.linkId} account={account} />
              ))}
            </ul>
          )}
          {(["steam", "riot"] as const).map((provider) =>
            items.filter((account) => account.provider === provider).length <
            GAMING_LINKS_PER_PROVIDER ? (
              <LinkAccountCard key={provider} provider={provider} />
            ) : (
              <p key={provider} className="text-muted-foreground text-xs">
                {m.settings_gaming_limit({
                  count: GAMING_LINKS_PER_PROVIDER,
                  provider: PROVIDER_NAMES[provider],
                })}
              </p>
            ),
          )}
          <RiotDisclaimer className="text-muted-foreground text-xs" />
        </>
      )}
    </Section>
  );
}

/** Consent is asked for every link, and never carried over from an earlier one. */
function LinkAccountCard({ provider }: { provider: GamingProvider }) {
  const link = useAtomValue(startGamingLinkAtom);
  const [consent, setConsent] = useState(false);
  const consentId = useId();
  const name = PROVIDER_NAMES[provider];
  const texts = PROVIDER_TEXTS[provider];
  // The two cards share the mutation, so a result belongs to the one that asked.
  const isMine = link.variables?.provider === provider;

  return (
    <div className={`${PART} space-y-3`}>
      <div className="space-y-1">
        <h4 className="text-sm font-medium">{m.settings_gaming_link_title({ provider: name })}</h4>
        <p className="text-muted-foreground text-xs">{texts.link()}</p>
      </div>
      <div className="flex items-start gap-2.5 text-xs">
        <input
          id={consentId}
          type="checkbox"
          checked={consent}
          onChange={(event) => setConsent(event.target.checked)}
          className="border-border accent-primary mt-0.5 h-4 w-4 shrink-0 rounded"
        />
        <span className="text-muted-foreground">
          <label htmlFor={consentId} className="cursor-pointer">
            {texts.consent()}
          </label>{" "}
          <Link
            to="/privacy"
            target="_blank"
            rel="noopener noreferrer"
            className="text-link font-medium hover:underline"
          >
            {m.legal_privacy_policy()}
          </Link>
        </span>
      </div>
      {isMine && link.isError && (
        <p role="alert" className="text-destructive text-xs">
          {localizeGamingError(
            link.error,
            provider,
            m.settings_gaming_link_error({ provider: name }),
          )}
        </p>
      )}
      <Button
        size="sm"
        variant="outline"
        className="gap-2 rounded-full"
        disabled={!consent || link.isPending}
        onClick={() => link.mutate({ provider, consent })}
      >
        {isMine && link.isPending && (
          <Loader2 className="animate-spin motion-reduce:animate-none" />
        )}
        {m.settings_gaming_link({ provider: name })}
      </Button>
    </div>
  );
}

/** Seconds left before the next refresh, counted down while there are any. */
function useCooldown() {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(0);

  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= until) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [until]);

  const start = (end: number) => {
    setNow(Date.now());
    setUntil(end);
  };
  return [Math.max(0, Math.ceil((until - now) / 1000)), start] as const;
}

type Settings = Pick<
  GamingAccount,
  "visibility" | "showLibrary" | "showMatches" | "publicStatsProfile"
>;

function GamingAccountRow({ account }: { account: GamingAccount }) {
  const { linkId, provider, displayName } = account;
  const update = useAtomValue(updateGamingAccountAtom);
  const refresh = useAtomValue(refreshGamingAccountAtom);
  const handle = useAtomValue(viewerHandleAtom);
  // Only what the person changed, so one request saves it all and nothing else.
  const [draft, setDraft] = useState<Partial<Settings>>({});
  const [secondsLeft, startCooldown] = useCooldown();

  const settings: Settings = { ...account, ...draft };
  const isChanged =
    settings.visibility !== account.visibility ||
    settings.showLibrary !== account.showLibrary ||
    settings.showMatches !== account.showMatches ||
    settings.publicStatsProfile !== account.publicStatsProfile;
  // The rows share each mutation, so a result belongs to the row that asked.
  const saveIsMine = update.variables?.linkId === linkId;
  const refreshIsMine = refresh.variables?.linkId === linkId;
  const refreshError = refreshIsMine ? refresh.error : null;
  const cooldownIsOver =
    refreshError !== null && refreshCooldownSeconds(refreshError) !== null && secondsLeft === 0;

  return (
    <li className={`${PART} space-y-4`}>
      <div className="flex flex-wrap items-center gap-2">
        <bdi className="min-w-0 truncate text-sm font-medium">{displayName}</bdi>
        <Badge variant="secondary">{PROVIDER_NAMES[provider]}</Badge>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            className="gap-1.5 text-xs tabular-nums"
            disabled={refresh.isPending || secondsLeft > 0}
            onClick={() =>
              refresh.mutate(
                { linkId },
                {
                  onSuccess: ({ nextRefreshAt }) => startCooldown(Date.parse(nextRefreshAt)),
                  onError: (error) => {
                    const seconds = refreshCooldownSeconds(error);
                    if (seconds !== null) startCooldown(Date.now() + seconds * 1000);
                  },
                },
              )
            }
          >
            <RefreshCw
              className={
                refresh.isPending && refreshIsMine
                  ? "animate-spin motion-reduce:animate-none"
                  : undefined
              }
            />
            {secondsLeft > 0
              ? m.settings_gaming_refresh_wait({
                  time: `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`,
                })
              : m.settings_gaming_refresh()}
          </Button>
          <UnlinkButton account={account} />
        </div>
      </div>
      {refreshIsMine && refresh.isSuccess && (
        <p role="status" className="text-muted-foreground text-xs">
          {m.settings_gaming_refresh_started()}
        </p>
      )}
      {refreshError && !cooldownIsOver && (
        <p role="alert" className="text-destructive text-xs">
          {localizeGamingError(refreshError, provider, m.settings_gaming_refresh_error())}
        </p>
      )}

      {provider === "riot" && handle && <LinkedRiotGames handle={handle} linkId={linkId} />}

      <div className="space-y-2">
        <p className="text-sm font-medium">{m.settings_gaming_visibility_label()}</p>
        <SegmentedControl
          label={m.settings_gaming_visibility_label()}
          // Wraps, so that the choice in force is never scrolled out of sight.
          className="flex-wrap rounded-2xl"
        >
          {VISIBILITIES.map(([value, label]) => (
            <SegmentedControlItem
              key={value}
              active={settings.visibility === value}
              onClick={() => {
                if (!update.isPending) setDraft({ ...draft, visibility: value });
              }}
            >
              {label()}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>
      {provider === "steam" ? (
        <SettingSwitch
          label={m.settings_gaming_library_label()}
          hint={m.settings_gaming_library_hint()}
          checked={settings.showLibrary}
          disabled={update.isPending}
          onChange={(showLibrary) => setDraft({ ...draft, showLibrary })}
        />
      ) : (
        <>
          <SettingSwitch
            label={m.settings_gaming_matches_label()}
            hint={m.settings_gaming_matches_hint()}
            checked={settings.showMatches}
            disabled={update.isPending}
            onChange={(showMatches) => setDraft({ ...draft, showMatches })}
          />
          <SettingSwitch
            label={m.settings_gaming_stats_label()}
            hint={m.settings_gaming_stats_hint()}
            checked={settings.publicStatsProfile}
            disabled={update.isPending}
            onChange={(publicStatsProfile) => setDraft({ ...draft, publicStatsProfile })}
          />
        </>
      )}
      {saveIsMine && update.isError && (
        <p role="alert" className="text-destructive text-xs">
          {localizeGamingError(update.error, provider, m.settings_gaming_save_error())}
        </p>
      )}
      {saveIsMine && update.isSuccess && !isChanged && (
        <p role="status" className="text-muted-foreground text-xs">
          {m.settings_gaming_saved()}
        </p>
      )}
      {isChanged && (
        <Button
          size="sm"
          className="rounded-full"
          disabled={update.isPending}
          onClick={() =>
            update.mutate({ linkId, settings: draft }, { onSuccess: () => setDraft({}) })
          }
        >
          {m.common_save()}
        </Button>
      )}
    </li>
  );
}

/** The games Gaming found on the account: the profile's answer has them, the settings list does not. */
function LinkedRiotGames({ handle, linkId }: { handle: string; linkId: string }) {
  const gaming = useAtomValue(userGamingAtomFamily(handle));
  const account = gaming.data?.accounts.find((shown) => shown.linkId === linkId);
  return account ? <RiotGames games={account.games} /> : null;
}

function SettingSwitch({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-1">
      <label htmlFor={id} className="cursor-pointer text-sm font-medium">
        {label}
      </label>
      <InfoTip label={m.settings_gaming_hint_label({ label })}>{hint}</InfoTip>
      <Switch
        id={id}
        className="ml-auto"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onCheckedChange={onChange}
      />
    </div>
  );
}

function UnlinkButton({ account: { linkId, provider, displayName } }: { account: GamingAccount }) {
  const removal = useAtomValue(removeGamingAccountAtom);
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="text-destructive text-xs"
        aria-label={m.settings_gaming_unlink_title({ name: displayName })}
        onClick={() => {
          removal.reset();
          setOpen(true);
        }}
      >
        {m.settings_gaming_unlink()}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{m.settings_gaming_unlink_title({ name: displayName })}</DialogTitle>
            <DialogDescription>{PROVIDER_TEXTS[provider].unlink()}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {removal.isError && (
              <p role="alert" className="text-destructive text-xs">
                {localizeGamingError(removal.error, provider, m.settings_gaming_unlink_error())}
              </p>
            )}
            <div className="flex gap-3">
              <Button
                variant="outline"
                className="flex-1 rounded-full"
                onClick={() => setOpen(false)}
              >
                {m.common_cancel()}
              </Button>
              <Button
                variant="destructive"
                className="flex-1 rounded-full"
                disabled={removal.isPending}
                onClick={() => removal.mutate({ linkId })}
              >
                {m.settings_gaming_unlink()}
              </Button>
            </div>
          </div>
        </ResponsiveDialogContent>
      </Dialog>
    </>
  );
}
