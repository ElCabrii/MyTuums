import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Gamepad2, Loader2, RefreshCw } from "lucide-react";
import { GAMING_LINKS_PER_PROVIDER } from "@my-tuums/api/constants";
import {
  myGamingAccountsAtom,
  refreshGamingAccountAtom,
  removeGamingAccountAtom,
  startSteamLinkAtom,
  updateGamingAccountAtom,
  type GamingAccount,
} from "@/atoms/gaming";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { SegmentedControl, SegmentedControlItem } from "@/components/segmented-control";
import { Section } from "@/components/settings/section";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { localizeApiError } from "@/lib/api-error-message";
import { localizeGamingError, refreshCooldownSeconds } from "@/lib/gaming-error";
import { lostToError } from "@/lib/load-error";
import { m } from "@/paraglide/messages.js";

const PROVIDER_LABELS = {
  steam: "Steam",
  riot: "Riot Games",
} satisfies Record<GamingAccount["provider"], string>;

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
          {items.filter(({ provider }) => provider === "steam").length <
          GAMING_LINKS_PER_PROVIDER ? (
            <LinkSteamCard />
          ) : (
            <p className="text-muted-foreground text-xs">
              {m.settings_gaming_limit({ count: GAMING_LINKS_PER_PROVIDER })}
            </p>
          )}
        </>
      )}
    </Section>
  );
}

/** Consent is asked for every link, and never carried over from an earlier one. */
function LinkSteamCard() {
  const link = useAtomValue(startSteamLinkAtom);
  const [consent, setConsent] = useState(false);

  return (
    <div className="border-border/50 bg-background/40 space-y-3 rounded-2xl border p-4">
      <div className="space-y-1">
        <h4 className="text-sm font-medium">{m.settings_gaming_link_title()}</h4>
        <p className="text-muted-foreground text-xs">{m.settings_gaming_link_body()}</p>
      </div>
      <div className="flex items-start gap-2.5 text-xs">
        <input
          id="gaming-consent"
          type="checkbox"
          checked={consent}
          onChange={(event) => setConsent(event.target.checked)}
          className="border-border accent-primary mt-0.5 h-4 w-4 shrink-0 rounded"
        />
        <span className="text-muted-foreground">
          <label htmlFor="gaming-consent" className="cursor-pointer">
            {m.settings_gaming_consent()}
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
      {link.isError && (
        <p role="alert" className="text-destructive text-xs">
          {localizeGamingError(link.error, m.settings_gaming_link_error())}
        </p>
      )}
      <Button
        size="sm"
        className="gap-2 rounded-full"
        disabled={!consent || link.isPending}
        onClick={() => link.mutate(consent)}
      >
        {link.isPending && <Loader2 className="animate-spin motion-reduce:animate-none" />}
        {m.settings_gaming_link()}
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

type Settings = Pick<GamingAccount, "visibility" | "showLibrary">;

function GamingAccountRow({ account }: { account: GamingAccount }) {
  const { linkId, displayName } = account;
  const update = useAtomValue(updateGamingAccountAtom);
  const refresh = useAtomValue(refreshGamingAccountAtom);
  // Only what the person changed, so one request saves it all and nothing else.
  const [draft, setDraft] = useState<Partial<Settings>>({});
  const [secondsLeft, startCooldown] = useCooldown();

  const { visibility, showLibrary } = { ...account, ...draft };
  const isChanged = visibility !== account.visibility || showLibrary !== account.showLibrary;
  // The rows share each mutation, so a result belongs to the row that asked.
  const saveIsMine = update.variables?.linkId === linkId;
  const refreshIsMine = refresh.variables?.linkId === linkId;
  const refreshError = refreshIsMine ? refresh.error : null;
  const cooldownIsOver =
    refreshError !== null && refreshCooldownSeconds(refreshError) !== null && secondsLeft === 0;

  return (
    <li className="border-border/50 bg-background/40 space-y-4 rounded-2xl border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 truncate text-sm font-medium">{displayName}</span>
        <Badge variant="secondary">{PROVIDER_LABELS[account.provider]}</Badge>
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
          {localizeGamingError(refreshError, m.settings_gaming_refresh_error())}
        </p>
      )}

      <div className="space-y-2">
        <p className="text-sm font-medium">{m.settings_gaming_visibility_label()}</p>
        <SegmentedControl label={m.settings_gaming_visibility_label()}>
          {VISIBILITIES.map(([value, label]) => (
            <SegmentedControlItem
              key={value}
              active={visibility === value}
              onClick={() => {
                if (!update.isPending) setDraft({ ...draft, visibility: value });
              }}
            >
              {label()}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>
      {account.provider === "steam" && (
        <label className="flex cursor-pointer items-center justify-between gap-4">
          <span className="space-y-1">
            <span className="block text-sm font-medium">{m.settings_gaming_library_label()}</span>
            <span className="text-muted-foreground block text-xs">
              {m.settings_gaming_library_hint()}
            </span>
          </span>
          <Switch
            checked={showLibrary}
            disabled={update.isPending}
            aria-label={m.settings_gaming_library_label()}
            onCheckedChange={(checked) => setDraft({ ...draft, showLibrary: checked })}
          />
        </label>
      )}
      {saveIsMine && update.isError && (
        <p role="alert" className="text-destructive text-xs">
          {localizeGamingError(update.error, m.settings_gaming_save_error())}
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

function UnlinkButton({ account: { linkId, displayName } }: { account: GamingAccount }) {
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
            <DialogDescription>{m.settings_gaming_unlink_body()}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {removal.isError && (
              <p role="alert" className="text-destructive text-xs">
                {localizeGamingError(removal.error, m.settings_gaming_unlink_error())}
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
