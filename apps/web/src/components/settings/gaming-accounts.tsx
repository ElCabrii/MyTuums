import { useEffect, useId, useState, type ReactNode } from "react";
import { useAtomValue } from "jotai";
import { ChevronDown, Loader2, RefreshCw } from "lucide-react";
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
import { PrivacyPolicyLink } from "@/components/privacy-policy-link";
import { RiotGames } from "@/components/riot-account-card";
import { RiotDisclaimer } from "@/components/riot-disclaimer";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import {
  AccountGroup,
  AccountRow,
  UnlinkButton,
  UnlinkDialog,
} from "@/components/settings/account-row";
import { StatsPageLink } from "@/components/stats-page-link";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { localizeApiError } from "@/lib/api-error-message";
import { CS2 } from "@/lib/cs2-match";
import { localizeGamingError, refreshCooldownSeconds } from "@/lib/gaming-error";
import { PROVIDER_NAMES, type LinkableProvider } from "@/lib/gaming-providers";
import { lostToError } from "@/lib/load-error";
import { rowAction } from "@/lib/row-action";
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
  faceit: {
    link: () => m.settings_gaming_link_body_faceit(),
    consent: () => m.settings_gaming_consent_faceit(),
    unlink: () => m.settings_gaming_unlink_body_faceit(),
  },
} satisfies Record<LinkableProvider, Record<"link" | "consent" | "unlink", () => string>>;

const VISIBILITIES = {
  only_me: {
    choice: () => m.settings_gaming_visibility_only_me(),
    summary: () => m.settings_gaming_visible_only_me(),
  },
  followers: {
    choice: () => m.settings_gaming_visibility_followers(),
    summary: () => m.settings_gaming_visible_followers(),
  },
  everyone: {
    choice: () => m.settings_gaming_visibility_everyone(),
    summary: () => m.settings_gaming_visible_everyone(),
  },
} satisfies Record<GamingAccount["visibility"], Record<"choice" | "summary", () => string>>;

/** The gaming accounts shown on the profile; none of them can sign in. */
export function GamingAccounts() {
  const accounts = useAtomValue(myGamingAccountsAtom);
  const isLost = !accounts.isPending && (!accounts.data || lostToError(accounts));

  return (
    <div className="space-y-4">
      <AccountGroup
        title={m.settings_gaming_title()}
        notice={
          accounts.isPending ? (
            <p role="status" className="sr-only">
              {m.settings_gaming_loading()}
            </p>
          ) : (
            accounts.isError && (
              <LoadErrorAlert
                className="mt-2 border-transparent"
                message={localizeApiError(accounts.error, m.settings_gaming_error())}
                query={accounts}
              />
            )
          )
        }
      >
        {!isLost &&
          (["steam", "riot", "faceit"] as const).map((provider) => (
            <ProviderAccounts
              key={provider}
              provider={provider}
              accounts={accounts.data?.items.filter((account) => account.provider === provider)}
            />
          ))}
      </AccountGroup>
      <RiotDisclaimer className="text-muted-foreground text-xs" />
    </div>
  );
}

/** One provider and, under it, the accounts linked there. */
function ProviderAccounts({
  provider,
  accounts,
}: {
  provider: LinkableProvider;
  /** Missing while they load. */
  accounts: GamingAccount[] | undefined;
}) {
  const removal = useAtomValue(removeGamingAccountAtom);
  // Here and not in the account's row, which an unlink takes off the page.
  const [unlinking, setUnlinking] = useState<GamingAccount>();
  const [isUnlinkOpen, setIsUnlinkOpen] = useState(false);
  const nameId = `provider-${provider}`;

  return (
    <li>
      <AccountRow name={PROVIDER_NAMES[provider]} nameId={nameId}>
        {!accounts ? (
          <Skeleton className="h-8 w-16 rounded-full" />
        ) : accounts.length < GAMING_LINKS_PER_PROVIDER ? (
          <LinkDialog provider={provider} nameId={nameId} isFirst={accounts.length === 0} />
        ) : (
          <p className="text-muted-foreground text-xs">
            {m.settings_gaming_limit({ count: GAMING_LINKS_PER_PROVIDER })}
          </p>
        )}
      </AccountRow>
      {accounts && accounts.length > 0 && (
        <ul aria-labelledby={nameId} className="pb-3 pl-4">
          {accounts.map((account) => (
            <GamingAccountItem
              key={account.linkId}
              account={account}
              onUnlink={() => {
                removal.reset();
                setUnlinking(account);
                setIsUnlinkOpen(true);
              }}
            />
          ))}
        </ul>
      )}
      <UnlinkDialog
        name={unlinking?.displayName ?? ""}
        body={PROVIDER_TEXTS[provider].unlink()}
        error={
          removal.isError && (
            <p role="alert" className="text-destructive text-sm">
              {localizeGamingError(removal.error, provider, m.settings_gaming_unlink_error())}
            </p>
          )
        }
        isOpen={isUnlinkOpen && !!accounts?.some(({ linkId }) => linkId === unlinking?.linkId)}
        isPending={removal.isPending}
        onClose={() => setIsUnlinkOpen(false)}
        onConfirm={() => {
          if (unlinking) removal.mutate({ linkId: unlinking.linkId });
        }}
        focusIds={[`gaming-${unlinking?.linkId}-unlink`, `${nameId}-link`]}
      />
    </li>
  );
}

/** Consent is asked for every link, and never carried over from an earlier one. */
function LinkDialog({
  provider,
  nameId,
  isFirst,
}: {
  provider: LinkableProvider;
  nameId: string;
  isFirst: boolean;
}) {
  const link = useAtomValue(startGamingLinkAtom);
  const [isOpen, setIsOpen] = useState(false);
  const [consent, setConsent] = useState(false);
  const consentId = useId();
  const name = PROVIDER_NAMES[provider];
  const texts = PROVIDER_TEXTS[provider];

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        // The answer sends the browser to the provider: too late to look cancelled.
        if (link.isPending) return;
        setIsOpen(open);
        if (!open) return;
        link.reset();
        setConsent(false);
      }}
    >
      <DialogTrigger
        render={
          <Button
            {...rowAction(nameId, "link")}
            size="sm"
            variant="secondary"
            // At 320 px the French label leaves "Riot Games" a few pixels short of one line.
            className={isFirst ? undefined : "max-sm:-ml-1 max-sm:px-2.5"}
          />
        }
      >
        {isFirst ? m.settings_linked_link() : m.settings_linked_link_another()}
      </DialogTrigger>
      <ResponsiveDialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{m.settings_gaming_link_title({ provider: name })}</DialogTitle>
          <DialogDescription>{texts.link()}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="flex items-start gap-3 text-sm">
            <input
              id={consentId}
              type="checkbox"
              checked={consent}
              onChange={(event) => setConsent(event.target.checked)}
              className="border-border accent-primary mt-0.5 h-4 w-4 shrink-0 rounded"
            />
            <span>
              <label htmlFor={consentId} className="cursor-pointer">
                {texts.consent()}
              </label>{" "}
              <PrivacyPolicyLink />
            </span>
          </div>
          {link.isError && (
            <p role="alert" className="text-destructive text-sm">
              {localizeGamingError(
                link.error,
                provider,
                m.settings_gaming_link_error({ provider: name }),
              )}
            </p>
          )}
          <Button
            className="w-full"
            disabled={!consent || link.isPending}
            onClick={() => link.mutate({ provider, consent })}
          >
            {link.isPending && <Loader2 className="animate-spin motion-reduce:animate-none" />}
            {m.settings_gaming_link({ provider: name })}
          </Button>
          {provider === "riot" && <RiotDisclaimer className="text-muted-foreground text-xs" />}
        </div>
      </ResponsiveDialogContent>
    </Dialog>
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
  | "visibility"
  | "showRanks"
  | "showLibrary"
  | "showMatches"
  | "publicStatsProfile"
  | "syncAchievements"
  | "syncDota2"
  | "showOnGamePages"
>;

function GamingAccountItem({
  account,
  onUnlink,
}: {
  account: GamingAccount;
  onUnlink: () => void;
}) {
  const { linkId, provider, displayName } = account;
  const update = useAtomValue(updateGamingAccountAtom);
  const refresh = useAtomValue(refreshGamingAccountAtom);
  const handle = useAtomValue(viewerHandleAtom);
  const [isOpen, setIsOpen] = useState(false);
  // Only what the person changed, so one request saves it all and nothing else.
  const [draft, setDraft] = useState<Partial<Settings>>({});
  const [secondsLeft, startCooldown] = useCooldown();

  const settings: Settings = { ...account, ...draft };
  const isChanged =
    settings.visibility !== account.visibility ||
    settings.showRanks !== account.showRanks ||
    settings.showLibrary !== account.showLibrary ||
    settings.showMatches !== account.showMatches ||
    settings.publicStatsProfile !== account.publicStatsProfile ||
    settings.syncAchievements !== account.syncAchievements ||
    settings.syncDota2 !== account.syncDota2 ||
    settings.showOnGamePages !== account.showOnGamePages;
  const asksGamePages = settings.showOnGamePages && !account.showOnGamePages;
  const isOnNoGamePage =
    settings.showOnGamePages && (settings.visibility === "only_me" || !settings.showLibrary);
  // The accounts share each mutation, so a result belongs to the one that asked.
  const saveIsMine = update.variables?.linkId === linkId;
  const refreshIsMine = refresh.variables?.linkId === linkId;
  const refreshError = refreshIsMine ? refresh.error : null;
  const cooldownIsOver =
    refreshError !== null && refreshCooldownSeconds(refreshError) !== null && secondsLeft === 0;

  const saveFailed = saveIsMine && update.isError;
  // Closed, the row must not pass for saved when it is not.
  const unsaved =
    !isOpen &&
    isChanged &&
    (saveFailed ? (
      <p role="alert" className="text-destructive">
        {m.settings_gaming_save_error()}
      </p>
    ) : (
      <p className="text-foreground font-medium">{m.settings_gaming_unsaved()}</p>
    ));

  const nameId = `gaming-${linkId}`;
  const panelId = `${nameId}-settings`;
  const visibilityId = `${nameId}-visibility`;

  return (
    <li>
      <AccountRow
        name={<bdi>{displayName}</bdi>}
        nameId={nameId}
        detail={unsaved || VISIBILITIES[account.visibility].summary()}
      >
        <Button
          {...rowAction(nameId, "manage")}
          size="sm"
          variant="ghost"
          aria-expanded={isOpen}
          aria-controls={panelId}
          // Its hit area is the row's, which a press must not shrink by moving the button.
          className="after:absolute after:inset-0 active:not-aria-[haspopup]:translate-none"
          onClick={() => setIsOpen(!isOpen)}
        >
          {m.settings_linked_manage()}
          <ChevronDown
            className="transition-transform group-aria-expanded/button:rotate-180 motion-reduce:transition-none"
            aria-hidden="true"
          />
        </Button>
      </AccountRow>
      {/* Hidden and not removed: closing it keeps the changes that are not saved yet. */}
      <div id={panelId} hidden={!isOpen} className="space-y-3 pt-1 pb-4">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={visibilityId} className="text-sm">
            {m.settings_gaming_visibility_label()}
          </label>
          <Select
            value={settings.visibility}
            items={Object.entries(VISIBILITIES).map(([value, { choice }]) => ({
              value,
              label: choice(),
            }))}
            disabled={update.isPending}
            onValueChange={(visibility) => {
              if (visibility !== null) setDraft({ ...draft, visibility });
            }}
          >
            <SelectTrigger id={visibilityId} size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(["only_me", "followers", "everyone"] as const).map((value) => (
                <SelectItem key={value} value={value}>
                  {VISIBILITIES[value].choice()}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {provider === "steam" ? (
          <>
            <SettingSwitch
              label={m.settings_gaming_library_label()}
              hint={m.settings_gaming_library_hint()}
              checked={settings.showLibrary}
              disabled={update.isPending}
              onChange={(showLibrary) => setDraft({ ...draft, showLibrary })}
            />
            <SettingSwitch
              label={m.settings_gaming_achievements_label()}
              hint={m.settings_gaming_achievements_hint()}
              checked={settings.syncAchievements}
              disabled={update.isPending}
              onChange={(syncAchievements) => setDraft({ ...draft, syncAchievements })}
              notice={
                settings.syncAchievements !== account.syncAchievements &&
                (settings.syncAchievements ? (
                  <>
                    {m.settings_gaming_achievements_consent()} <PrivacyPolicyLink />
                  </>
                ) : (
                  m.settings_gaming_achievements_erasure()
                ))
              }
            />
            <SettingSwitch
              label={m.settings_gaming_game_pages_label()}
              hint={m.settings_gaming_game_pages_hint()}
              checked={settings.showOnGamePages}
              // It shows nobody without the library, but can always be turned off.
              disabled={update.isPending || (!settings.showLibrary && !settings.showOnGamePages)}
              onChange={(showOnGamePages) => setDraft({ ...draft, showOnGamePages })}
              notice={
                (asksGamePages || isOnNoGamePage) && (
                  <>
                    {asksGamePages && (
                      <>
                        {m.settings_gaming_game_pages_consent()} <PrivacyPolicyLink />{" "}
                      </>
                    )}
                    {isOnNoGamePage && (
                      <span className="block font-medium not-first:mt-1.5">
                        {m.settings_gaming_game_pages_nobody()}
                      </span>
                    )}
                  </>
                )
              }
            />
            {handle && (
              <Dota2Switches
                handle={handle}
                account={account}
                settings={settings}
                disabled={update.isPending}
                onSync={(syncDota2) => {
                  // Whether to show the matches is chosen again with them.
                  const changed = { ...draft, syncDota2 };
                  delete changed.showMatches;
                  setDraft(changed);
                }}
                onShow={(showMatches) => setDraft({ ...draft, showMatches })}
              />
            )}
          </>
        ) : (
          <>
            {provider === "faceit" && (
              <SettingSwitch
                label={m.settings_gaming_level_label()}
                hint={m.settings_gaming_level_hint()}
                checked={settings.showRanks}
                disabled={update.isPending}
                onChange={(showRanks) => setDraft({ ...draft, showRanks })}
              />
            )}
            <SettingSwitch
              label={m.settings_gaming_matches_label()}
              hint={
                provider === "faceit"
                  ? m.settings_gaming_matches_hint_faceit()
                  : m.settings_gaming_matches_hint()
              }
              checked={settings.showMatches}
              disabled={update.isPending}
              onChange={(showMatches) => setDraft({ ...draft, showMatches })}
            />
            <SettingSwitch
              label={m.settings_gaming_stats_label()}
              hint={
                provider === "faceit"
                  ? m.settings_gaming_stats_hint_faceit()
                  : m.settings_gaming_stats_hint()
              }
              checked={settings.publicStatsProfile}
              disabled={update.isPending}
              onChange={(publicStatsProfile) => setDraft({ ...draft, publicStatsProfile })}
            />
            {account.publicStatsProfile && handle && (
              <PublicStatsLinks handle={handle} linkId={linkId} />
            )}
          </>
        )}
        {saveFailed && (
          <p role="alert" className="text-destructive text-sm">
            {localizeGamingError(update.error, provider, m.settings_gaming_save_error())}
          </p>
        )}
        {refreshError && !cooldownIsOver && (
          <p role="alert" className="text-destructive text-sm">
            {localizeGamingError(refreshError, provider, m.settings_gaming_refresh_error())}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            className="w-full sm:mr-auto sm:w-auto"
            disabled={!isChanged || update.isPending}
            onClick={() =>
              update.mutate({ linkId, settings: draft }, { onSuccess: () => setDraft({}) })
            }
          >
            {m.common_save()}
          </Button>
          <Button
            {...rowAction(nameId, "refresh")}
            size="sm"
            variant="secondary"
            className="flex-1 tabular-nums sm:flex-none"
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
          <UnlinkButton nameId={nameId} className="flex-1 sm:flex-none" onClick={onUnlink} />
        </div>
      </div>
    </li>
  );
}

/**
 * Dota 2 on a Steam account, for whoever has it on or can turn it on: the profile's answer says
 * whether Gaming has it open, the settings list does not.
 */
function Dota2Switches({
  handle,
  account,
  settings,
  disabled,
  onSync,
  onShow,
}: {
  handle: string;
  account: GamingAccount;
  settings: Settings;
  disabled: boolean;
  onSync: (syncDota2: boolean) => void;
  onShow: (showMatches: boolean) => void;
}) {
  const gaming = useAtomValue(userGamingAtomFamily(handle));
  const isOffered = gaming.data?.accounts.some(
    ({ linkId, offersDota2 }) => linkId === account.linkId && offersDota2,
  );
  if (!account.syncDota2 && !isOffered) return null;
  const { syncDota2, showMatches } = settings;
  return (
    <>
      <SettingSwitch
        label={m.settings_gaming_dota2_label()}
        hint={m.settings_gaming_dota2_hint()}
        checked={syncDota2}
        disabled={disabled}
        onChange={onSync}
        notice={
          syncDota2 !== account.syncDota2 &&
          (syncDota2 ? (
            <>
              {m.settings_gaming_dota2_consent()} <PrivacyPolicyLink />
            </>
          ) : (
            m.settings_gaming_dota2_erasure()
          ))
        }
      />
      <SettingSwitch
        label={m.settings_gaming_matches_label()}
        hint={m.settings_gaming_matches_hint_dota2()}
        checked={syncDota2 && showMatches}
        disabled={disabled || !syncDota2}
        onChange={onShow}
      />
    </>
  );
}

/** The pages behind "Public stats page". The profile's answer has them, the settings list does not. */
function PublicStatsLinks({ handle, linkId }: { handle: string; linkId: string }) {
  const gaming = useAtomValue(userGamingAtomFamily(handle));
  const account = gaming.data?.accounts.find((shown) => shown.linkId === linkId);
  if (!account) return null;
  const { games, publicPath } = account;
  return publicPath ? (
    <p className="text-xs">
      <StatsPageLink name={CS2} publicPath={publicPath} />
    </p>
  ) : (
    <RiotGames games={games.filter((played) => played.publicPath !== null)} />
  );
}

function SettingSwitch({
  label,
  hint,
  checked,
  disabled,
  onChange,
  notice,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  /** What saving the change means. In view and not in the hint, because it must be read first. */
  notice?: ReactNode;
}) {
  const id = useId();
  const noticeId = `${id}-notice`;
  return (
    <div>
      <div className="flex items-center gap-1">
        <label htmlFor={id} className="cursor-pointer text-sm">
          {label}
        </label>
        <InfoTip label={m.settings_gaming_hint_label({ label })}>{hint}</InfoTip>
        <Switch
          id={id}
          className="ml-auto"
          checked={checked}
          disabled={disabled}
          aria-label={label}
          aria-describedby={notice ? noticeId : undefined}
          onCheckedChange={onChange}
        />
      </div>
      {/* There before its text is, so a screen reader announces it. */}
      {notice !== undefined && (
        <p id={noticeId} role="status" className="text-sm not-empty:mt-1.5">
          {notice}
        </p>
      )}
    </div>
  );
}
