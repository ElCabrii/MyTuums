import type { SendEmail } from "@cloudflare/workers-types";
import { type EmailAction, renderBrandedEmail } from "./email-templates/shell.js";

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Safe delivery classification; provider messages and causes are deliberately discarded. */
export class EmailDeliveryError extends Error {
  constructor(readonly retryable: boolean) {
    super("Email sending failed.");
    this.name = "EmailDeliveryError";
  }
}

/** Bind outgoing mail to this environment's verified Cloudflare sender. */
export function createEmailSender(binding: SendEmail, from: string) {
  return async (email: OutgoingEmail): Promise<void> => {
    const message = { from, ...email };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let retryable: boolean;
      try {
        await binding.send(message);
        return;
      } catch (error) {
        retryable =
          error instanceof Error &&
          "code" in error &&
          (error.code === "E_RATE_LIMIT_EXCEEDED" || error.code === "E_INTERNAL_SERVER_ERROR");
        // The binding has no idempotency key. Unknown failures may follow an
        // accepted send, so only documented temporary errors are retried.
        if (retryable && attempt < 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
          continue;
        }
      }
      // Provider diagnostics may include addresses or capabilities. Neither the
      // message nor the cause may escape into caller logs or HTTP responses.
      throw new EmailDeliveryError(retryable);
    }
  };
}

/**
 * The two locales the server-side email copy ships in.
 *
 * The app ships in English and French, and the message catalogue in
 * `apps/web/messages/` cannot reach the server — so the copy for the auth and
 * moderation emails lives here, keyed the same two ways.
 *
 * The locale comes off the same `PARAGLIDE_LOCALE` cookie the web app sets
 * (resolution is `["cookie", "globalVariable", "baseLocale"]`, with no URL
 * segment), which is also what `i18n.ts` hands the Better Auth i18n plugin for
 * error messages. One cookie decides the language of everything the server
 * produces.
 */
export type EmailLocale = "en" | "fr";

type EmailCopy = Pick<OutgoingEmail, "subject" | "text">;

interface EmailRenderOptions {
  action?: EmailAction;
  otp?: string;
}

/**
 * Gives every auth and moderation message one branded HTML family while the
 * locale-specific copy remains the source of truth for both multipart parts.
 *
 * The HTML renders through the owned emailcn-style templates in
 * `./email-templates/` (a custom `theme-mytuums` over `react-email`
 * primitives): the action URL survives only as the CTA button's `href`,
 * quoted URLs stay visible safe links, and moderator- and author-supplied
 * copy is escaped structurally — every string reaches the client as a React
 * text child, so there is no hand-rolled escaper left to drift. Async
 * because `react-email`'s `render` inlines styles asynchronously.
 */
async function brandedEmail(
  webOrigin: string,
  copy: EmailCopy,
  locale: EmailLocale,
  options: EmailRenderOptions = {},
): Promise<Omit<OutgoingEmail, "to">> {
  return {
    ...copy,
    html: await renderBrandedEmail({
      subject: copy.subject,
      text: copy.text,
      locale,
      logoUrl: new URL("/mytuums-192.png", webOrigin).href,
      action: options.action,
      otp: options.otp,
    }),
  };
}

const ACTION_LABELS = {
  verify: {
    en: "Verify my email address",
    fr: "Vérifier mon adresse e-mail",
  },
  reset: {
    en: "Reset my password",
    fr: "Réinitialiser mon mot de passe",
  },
  appeal: {
    en: "Appeal this decision",
    fr: "Contester cette décision",
  },
  keepAccount: {
    en: "Sign in to keep my account",
    fr: "Me connecter pour conserver mon compte",
  },
  logins: {
    en: "Review my logins",
    fr: "Voir mes connexions",
  },
  signIn: {
    en: "Sign in",
    fr: "Me connecter",
  },
  approveEmailChange: {
    en: "Approve email change",
    fr: "Approuver le changement",
  },
  confirmEmailChange: {
    en: "Confirm this address",
    fr: "Confirmer cette adresse",
  },
} satisfies Record<
  | "verify"
  | "reset"
  | "appeal"
  | "keepAccount"
  | "logins"
  | "signIn"
  | "approveEmailChange"
  | "confirmEmailChange",
  Record<EmailLocale, string>
>;

/** The email locale for this request: the PARAGLIDE_LOCALE cookie when it is exactly "fr", else the base locale. */
export function localeFromRequest(headers: Headers | undefined): EmailLocale {
  const cookie = headers?.get("cookie");
  if (!cookie) return "en";

  // Deliberately a loose match rather than a full cookie parse: the only
  // question is whether the value is exactly "fr", and anything else — absent,
  // malformed, or a locale that was removed from the catalogue — falls back to
  // the base locale rather than erroring.
  return /(?:^|;\s*)PARAGLIDE_LOCALE=fr(?:;|$)/.test(cookie) ? "fr" : "en";
}

/**
 * Human-readable labels for the four roles, per locale — the role-change
 * email translates the code the database stores. Unknown codes pass through
 * untranslated rather than erroring; the map must never throw.
 */
const ROLE_LABEL = new Map<string, Record<EmailLocale, string>>([
  ["user", { en: "user", fr: "utilisateur" }],
  ["moderator", { en: "moderator", fr: "modérateur" }],
  ["staff", { en: "staff", fr: "membre du staff" }],
  ["admin", { en: "administrator", fr: "administrateur" }],
]);

/**
 * Formats a date for email copy — long date and short time in the email's own
 * locale, so a suspension email names the exact hour it lifts, not just the day.
 */
function formatDateTime(date: Date, locale: EmailLocale, timeZone?: string): string {
  return date.toLocaleString(locale === "fr" ? "fr-FR" : "en-US", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone,
  });
}

/** A calendar date in UTC, so the purge day reads the same wherever the mail is opened. */
function formatUtcDate(date: Date, locale: EmailLocale): string {
  return `${date.toLocaleDateString(locale === "fr" ? "fr-FR" : "en-US", {
    dateStyle: "long",
    timeZone: "UTC",
  })} (UTC)`;
}

/** What the sign-in notice says about the new app login; never the token, code or address. */
interface NativeSignInArgs {
  platform: "ios" | "android" | "desktop";
  deviceName: string | null;
  at: Date;
  loginsUrl: string;
}

const NATIVE_PLATFORM_LABEL = {
  ios: { en: "iOS", fr: "iOS" },
  android: { en: "Android", fr: "Android" },
  desktop: { en: "desktop", fr: "ordinateur" },
} satisfies Record<NativeSignInArgs["platform"], Record<EmailLocale, string>>;

/**
 * The "your post" block of a removal notice.
 *
 * An image-only post (issue #202) stores `content` as `""`, and quoting that
 * verbatim reads as an empty pair of quotes — the notice would then name
 * nothing the author could recognise the post by. So the quote block is
 * dropped entirely when there is no text and the attachments are counted
 * instead; a post carrying both gets the count alongside its quote.
 * "image"/"images" pluralizes identically in both locales, which is why the
 * count itself is built once rather than per-locale.
 */
function removedPostSummary(
  { postText, attachmentCount }: RemovalArgs,
  locale: EmailLocale,
): string {
  const images = attachmentCount === 1 ? "1 image" : `${attachmentCount} images`;
  const suffix = attachmentCount > 0 ? ` (${images})` : "";
  if (locale === "fr") {
    if (postText.length === 0) return `Votre publication : ${images}, sans texte.`;
    return `Votre publication${suffix} :\n« ${postText} »`;
  }
  if (postText.length === 0) return `Your post: ${images}, no text.`;
  return `Your post${suffix}:\n"${postText}"`;
}

/** The address the legal pages publish (`apps/web/messages/`). */
const CONTACT_EMAIL = "contact@mytuums.com";

/** What every notice of a contestable decision states: the reason and how to contest it. */
interface DecisionArgs {
  reason: string;
  appealUrl: string;
  /** How long `appealUrl` works, in days. */
  appealDays: number;
  /**
   * Whether an open report existed when the decision was made. Never who or how many.
   * Absent on a notice queued before this was recorded, which then says neither.
   */
  reported?: boolean;
}

/** What a removal notice is built from — the post it describes, plus the decision. */
interface RemovalArgs extends DecisionArgs {
  postText: string;
  /** How many images the removed post carried; 0 for a text-only post. */
  attachmentCount: number;
}

/**
 * The appeal link, who decided, on what basis, and what remains after an appeal.
 * "Section 5" is `legal_terms_use_title` in `apps/web/messages/`: renumber both together.
 */
function decisionFooter(
  { appealUrl, appealDays, reported }: DecisionArgs,
  locale: EmailLocale,
): string {
  if (locale === "fr") {
    const origin =
      reported === undefined
        ? ""
        : reported
          ? ", à la suite d'un signalement"
          : ", de notre propre initiative";
    return (
      `Si vous pensez qu'il s'agit d'une erreur, vous pouvez faire appel de cette décision :\n${appealUrl}\n\n` +
      `Cette décision a été prise par une personne${origin}. ` +
      `Elle repose sur la section 5 de nos Conditions d'utilisation et, si le motif le précise, sur la loi. ` +
      `Vous pouvez la contester pendant ${appealDays} jours avec le lien ci-dessus. ` +
      `Passé ce délai, écrivez à ${CONTACT_EMAIL}. Vous pouvez aussi saisir la justice.`
    );
  }
  const origin =
    reported === undefined ? "" : reported ? ", after a report" : ", on our own initiative";
  return (
    `If you believe this was a mistake, you can appeal the decision:\n${appealUrl}\n\n` +
    `This decision was made by a person${origin}. ` +
    `It is based on section 5 of our Terms of Service and, where the reason says so, on the law. ` +
    `You can appeal with the link above for ${appealDays} days. ` +
    `After that, write to ${CONTACT_EMAIL}. You can also go to court.`
  );
}

/** What an account-deletion notice is built from: the purge date and the plain sign-in link. */
interface AccountDeletionArgs {
  scheduledFor: Date;
  signInUrl: string;
}

const copy = {
  /**
   * Account deletion (docs/product.md). Neither message carries a secret: the
   * link is the public sign-in page, and signing in is itself the cancellation.
   */
  accountDeletion: {
    scheduled: {
      en: ({ scheduledFor, signInUrl }: AccountDeletionArgs) => ({
        subject: "Your MyTuums account is scheduled for deletion",
        text:
          `You asked us to delete your MyTuums account. It is deactivated now: your profile and ` +
          `posts are hidden from other people.\n\n` +
          `Your account and its data will be permanently deleted on ${formatUtcDate(scheduledFor, "en")}. ` +
          `If you change your mind, sign in before then and the deletion is cancelled and ` +
          `everything comes back.\n\n${signInUrl}\n\n` +
          `If you didn't ask for this, sign in now to cancel it and change your password.`,
      }),
      fr: ({ scheduledFor, signInUrl }: AccountDeletionArgs) => ({
        subject: "La suppression de votre compte MyTuums est programmée",
        text:
          `Vous avez demandé la suppression de votre compte MyTuums. Il est désactivé dès maintenant : ` +
          `votre profil et vos publications sont masqués aux autres personnes.\n\n` +
          `Votre compte et ses données seront définitivement supprimés le ${formatUtcDate(scheduledFor, "fr")}. ` +
          `Si vous changez d'avis, connectez-vous avant cette date : la suppression est annulée et ` +
          `tout est rétabli.\n\n${signInUrl}\n\n` +
          `Si vous n'êtes pas à l'origine de cette demande, connectez-vous maintenant pour l'annuler et changez votre mot de passe.`,
      }),
    },
    reminder: {
      en: ({ scheduledFor, signInUrl }: AccountDeletionArgs) => ({
        subject: "Your MyTuums account will be deleted soon",
        text:
          `Your MyTuums account will be permanently deleted on ${formatUtcDate(scheduledFor, "en")}.\n\n` +
          `To keep it, sign in before then: the deletion is cancelled and your profile and posts ` +
          `come back.\n\n${signInUrl}`,
      }),
      fr: ({ scheduledFor, signInUrl }: AccountDeletionArgs) => ({
        subject: "Votre compte MyTuums sera bientôt supprimé",
        text:
          `Votre compte MyTuums sera définitivement supprimé le ${formatUtcDate(scheduledFor, "fr")}.\n\n` +
          `Pour le conserver, connectez-vous avant cette date : la suppression est annulée et votre ` +
          `profil et vos publications reviennent.\n\n${signInUrl}`,
      }),
    },
  },
  nativeSignIn: {
    en: ({ platform, deviceName, at, loginsUrl }: NativeSignInArgs) => ({
      subject: "New sign-in to the MyTuums app",
      text:
        `Your MyTuums account was just signed in to from the ${NATIVE_PLATFORM_LABEL[platform].en} app` +
        `${deviceName ? ` on "${deviceName}"` : ""}.\n\n` +
        `When: ${formatDateTime(at, "en", "UTC")} UTC\n\n` +
        `If this was you, there is nothing to do. If it wasn't, end this login in ` +
        `Settings > Security > Logins, then change your password:\n${loginsUrl}`,
    }),
    fr: ({ platform, deviceName, at, loginsUrl }: NativeSignInArgs) => ({
      subject: "Nouvelle connexion à l'app MyTuums",
      text:
        `Votre compte MyTuums vient d'être connecté depuis l'app ${NATIVE_PLATFORM_LABEL[platform].fr}` +
        `${deviceName ? ` sur « ${deviceName} »` : ""}.\n\n` +
        `Quand : ${formatDateTime(at, "fr", "UTC")} UTC\n\n` +
        `Si c'était vous, il n'y a rien à faire. Sinon, mettez fin à cette connexion dans ` +
        `Paramètres > Sécurité > Connexions, puis changez votre mot de passe :\n${loginsUrl}`,
    }),
  },
  otp: {
    en: (otp: string) => ({
      subject: "Your MyTuums verification code",
      text:
        `Your MyTuums verification code is ${otp}\n\n` +
        "It expires in a few minutes. If you didn't try to sign in, someone may " +
        "have your password — change it and turn on two-factor authentication.",
    }),
    fr: (otp: string) => ({
      subject: "Votre code de vérification MyTuums",
      text:
        `Votre code de vérification MyTuums est ${otp}\n\n` +
        "Il expire dans quelques minutes. Si vous n'avez pas tenté de vous " +
        "connecter, quelqu'un connaît peut-être votre mot de passe : changez-le " +
        "et activez la double authentification.",
    }),
  },
  verify: {
    en: (url: string) => ({
      subject: "Confirm your MyTuums email address",
      text: `Confirm your email address to finish setting up your account:\n\n${url}\n\nIf you didn't create a MyTuums account, ignore this message.`,
    }),
    fr: (url: string) => ({
      subject: "Confirmez votre adresse e-mail MyTuums",
      text: `Confirmez votre adresse e-mail pour terminer la création de votre compte :\n\n${url}\n\nSi vous n'avez pas créé de compte MyTuums, ignorez ce message.`,
    }),
  },
  existingAccount: {
    en: (signInUrl: string, resetUrl: string) => ({
      subject: "You already have a MyTuums account",
      text: `Someone just tried to create a MyTuums account with this email address, which already has one. If it was you, sign in:\n\n${signInUrl}\n\nForgot your password? Choose a new one here: ${resetUrl}\n\nIf it wasn't you, ignore this message: nothing changed on your account.`,
    }),
    fr: (signInUrl: string, resetUrl: string) => ({
      subject: "Vous avez déjà un compte MyTuums",
      text: `Quelqu'un vient d'essayer de créer un compte MyTuums avec cette adresse e-mail, qui en a déjà un. Si c'était vous, connectez-vous :\n\n${signInUrl}\n\nMot de passe oublié ? Choisissez-en un nouveau ici : ${resetUrl}\n\nSi ce n'était pas vous, ignorez ce message : rien n'a changé sur votre compte.`,
    }),
  },
  reset: {
    en: (url: string) => ({
      subject: "Reset your MyTuums password",
      text: `Choose a new password using the link below:\n\n${url}\n\nIf you didn't ask to reset your password, ignore this message — your current password still works.`,
    }),
    fr: (url: string) => ({
      subject: "Réinitialisez votre mot de passe MyTuums",
      text: `Choisissez un nouveau mot de passe avec le lien ci-dessous :\n\n${url}\n\nSi vous n'avez pas demandé de réinitialisation, ignorez ce message : votre mot de passe actuel reste valable.`,
    }),
  },
  /**
   * The email address change (docs/security.md, "Email address change"). No
   * message names the account or the other address: a wrong or forwarded inbox
   * must learn neither.
   */
  emailChange: {
    approve: {
      en: (url: string) => ({
        subject: "Approve the change of your MyTuums email address",
        text:
          `Someone asked to change the email address of your MyTuums account. ` +
          `This is step 1 of 2: if it was you, open the link while signed in to that account and approve. ` +
          `We'll then send a second link to the new address.\n\n${url}\n\n` +
          `The link works once, for one hour.\n\n` +
          `If it wasn't you, don't approve: nothing changes. ` +
          `Change your password and end the logins you don't recognize.`,
      }),
      fr: (url: string) => ({
        subject: "Approuvez le changement de votre adresse e-mail MyTuums",
        text:
          `Quelqu'un a demandé à changer l'adresse e-mail de votre compte MyTuums. ` +
          `C'est l'étape 1 sur 2 : si c'était vous, ouvrez le lien en étant connecté à ce compte, puis approuvez. ` +
          `Nous enverrons ensuite un second lien à la nouvelle adresse.\n\n${url}\n\n` +
          `Le lien fonctionne une seule fois, pendant une heure.\n\n` +
          `Si ce n'était pas vous, n'approuvez pas : rien ne change. ` +
          `Changez votre mot de passe et mettez fin aux connexions que vous ne reconnaissez pas.`,
      }),
    },
    confirm: {
      en: (url: string) => ({
        subject: "Confirm your new email address",
        text:
          `Someone asked to use this address for their MyTuums account. ` +
          `If it was you, open the link while signed in to that account and confirm.\n\n${url}\n\n` +
          `The link works once, for one hour.\n\n` +
          `If it wasn't you, ignore this message: nothing changes.`,
      }),
      fr: (url: string) => ({
        subject: "Confirmez votre nouvelle adresse e-mail",
        text:
          `Quelqu'un a demandé à utiliser cette adresse pour son compte MyTuums. ` +
          `Si c'était vous, ouvrez le lien en étant connecté à ce compte, puis confirmez.\n\n${url}\n\n` +
          `Le lien fonctionne une seule fois, pendant une heure.\n\n` +
          `Si ce n'était pas vous, ignorez ce message : rien ne change.`,
      }),
    },
    // No sign-in button: signing in would cancel a pending account deletion.
    taken: {
      en: () => ({
        subject: "This address already has a MyTuums account",
        text:
          `Someone tried to use this address for another MyTuums account. Nothing changed.\n\n` +
          `If it was you, first change the address of the account that has it. ` +
          `If it wasn't you, ignore this message.`,
      }),
      fr: () => ({
        subject: "Cette adresse a déjà un compte MyTuums",
        text:
          `Quelqu'un a essayé d'utiliser cette adresse pour un autre compte MyTuums. Rien n'a changé.\n\n` +
          `Si c'était vous, changez d'abord l'adresse du compte qui l'utilise. ` +
          `Si ce n'était pas vous, ignorez ce message.`,
      }),
    },
    changed: {
      en: (at: Date, loginsUrl: string) => ({
        subject: "Your MyTuums email address was changed",
        text:
          `Your account no longer uses this address, since ${formatDateTime(at, "en", "UTC")} UTC.\n\n` +
          `If it was you, there is nothing to do. If it wasn't, sign in with your handle, ` +
          `change your password and end the other logins:\n${loginsUrl}\n\n` +
          `If you can't sign in, write to ${CONTACT_EMAIL}.`,
      }),
      fr: (at: Date, loginsUrl: string) => ({
        subject: "L'adresse e-mail de votre compte MyTuums a changé",
        text:
          `Votre compte n'utilise plus cette adresse depuis le ${formatDateTime(at, "fr", "UTC")} UTC.\n\n` +
          `Si c'était vous, il n'y a rien à faire. Sinon, connectez-vous avec votre pseudo, ` +
          `changez votre mot de passe et mettez fin aux autres connexions :\n${loginsUrl}\n\n` +
          `Si vous n'arrivez pas à vous connecter, écrivez à ${CONTACT_EMAIL}.`,
      }),
    },
  },
  /**
   * The moderation notices (issue #38). Every builder takes an `appealUrl`
   * where a decision can be contested — the signed-out HMAC link — because a
   * suspended or banned account cannot sign in to see anything else.
   */
  moderation: {
    removal: {
      en: (args: RemovalArgs) => ({
        subject: "Your post was removed from MyTuums",
        text:
          `A moderator removed your post.\n\n` +
          `Reason: ${args.reason}\n\n` +
          `${removedPostSummary(args, "en")}\n\n` +
          decisionFooter(args, "en"),
      }),
      fr: (args: RemovalArgs) => ({
        subject: "Votre publication a été retirée de MyTuums",
        text:
          `Un modérateur a retiré votre publication.\n\n` +
          `Motif : ${args.reason}\n\n` +
          `${removedPostSummary(args, "fr")}\n\n` +
          decisionFooter(args, "fr"),
      }),
    },
    restore: {
      en: () => ({
        subject: "Your post was restored",
        text: `Good news: a moderator restored your post. It is visible on MyTuums again.`,
      }),
      fr: () => ({
        subject: "Votre publication a été restaurée",
        text: `Bonne nouvelle : un modérateur a restauré votre publication. Elle est de nouveau visible sur MyTuums.`,
      }),
    },
    suspension: {
      en: (args: DecisionArgs & { expiresAt: Date }) => ({
        subject: "Your account was suspended",
        text:
          `Your MyTuums account has been suspended until ${formatDateTime(args.expiresAt, "en", "UTC")} UTC.\n\n` +
          `Reason: ${args.reason}\n\n` +
          decisionFooter(args, "en"),
      }),
      fr: (args: DecisionArgs & { expiresAt: Date }) => ({
        subject: "Votre compte a été suspendu",
        text:
          `Votre compte MyTuums a été suspendu jusqu'au ${formatDateTime(args.expiresAt, "fr", "UTC")} UTC.\n\n` +
          `Motif : ${args.reason}\n\n` +
          decisionFooter(args, "fr"),
      }),
    },
    unsuspension: {
      en: () => ({
        subject: "Your account is active again",
        text: `Good news: the suspension on your MyTuums account has been lifted. You can sign in again.`,
      }),
      fr: () => ({
        subject: "Votre compte est de nouveau actif",
        text: `Bonne nouvelle : la suspension de votre compte MyTuums a été levée. Vous pouvez vous reconnecter.`,
      }),
    },
    ban: {
      en: (args: DecisionArgs) => ({
        subject: "Your account was banned",
        text:
          `Your MyTuums account has been permanently banned.\n\n` +
          `Reason: ${args.reason}\n\n` +
          decisionFooter(args, "en"),
      }),
      fr: (args: DecisionArgs) => ({
        subject: "Votre compte a été banni",
        text:
          `Votre compte MyTuums a été banni définitivement.\n\n` +
          `Motif : ${args.reason}\n\n` +
          decisionFooter(args, "fr"),
      }),
    },
    unban: {
      en: () => ({
        subject: "Your account is no longer banned",
        text: `Good news: the ban on your MyTuums account has been lifted. You can sign in again.`,
      }),
      fr: () => ({
        subject: "Votre compte n'est plus banni",
        text: `Bonne nouvelle : le bannissement de votre compte MyTuums a été levé. Vous pouvez vous reconnecter.`,
      }),
    },
    role: {
      en: ({ role, reason }: { role: string; reason?: string }) => ({
        subject: "Your MyTuums role changed",
        text:
          `Your role on MyTuums is now ${ROLE_LABEL.get(role)?.en ?? role}.` +
          (reason ? `\n\nReason: ${reason}` : "") +
          `\n\nIf you didn't expect this change, contact the moderation team.`,
      }),
      fr: ({ role, reason }: { role: string; reason?: string }) => ({
        subject: "Votre rôle MyTuums a changé",
        text:
          `Votre rôle sur MyTuums est désormais ${ROLE_LABEL.get(role)?.fr ?? role}.` +
          (reason ? `\n\nMotif : ${reason}` : "") +
          `\n\nSi vous n'attendiez pas ce changement, contactez l'équipe de modération.`,
      }),
    },
    caseResolution: {
      en: ({ outcome, note }: { outcome: "actioned" | "dismissed"; note?: string }) => ({
        subject: "Your report was reviewed",
        text:
          (outcome === "actioned"
            ? `The MyTuums moderation team reviewed your report and took action. Thank you for letting us know.`
            : `The MyTuums moderation team reviewed the content you reported and decided no action was needed.`) +
          (note ? `\n\nModerator's note: ${note}` : "") +
          `\n\nIf you disagree, write to ${CONTACT_EMAIL}. You can also go to court.`,
      }),
      fr: ({ outcome, note }: { outcome: "actioned" | "dismissed"; note?: string }) => ({
        subject: "Votre signalement a été examiné",
        text:
          (outcome === "actioned"
            ? `L'équipe de modération de MyTuums a examiné votre signalement et a pris des mesures. Merci de nous avoir prévenus.`
            : `L'équipe de modération de MyTuums a examiné le contenu que vous avez signalé et a décidé qu'aucune mesure n'était nécessaire.`) +
          (note ? `\n\nNote du modérateur : ${note}` : "") +
          `\n\nSi vous n'êtes pas d'accord, écrivez à ${CONTACT_EMAIL}. Vous pouvez aussi saisir la justice.`,
      }),
    },
    resolution: {
      en: ({ outcome, note }: { outcome: "upheld" | "overturned"; note?: string }) => ({
        subject: "Your appeal was reviewed",
        text:
          (outcome === "overturned"
            ? `Good news: your appeal was reviewed and the original decision was reversed.`
            : `Your appeal was reviewed and the original decision stands.`) +
          (note ? `\n\nReviewer's note: ${note}` : "") +
          `\n\nThis closes our internal review. You can still go to court.`,
      }),
      fr: ({ outcome, note }: { outcome: "upheld" | "overturned"; note?: string }) => ({
        subject: "Votre appel a été examiné",
        text:
          (outcome === "overturned"
            ? `Bonne nouvelle : votre appel a été examiné et la décision initiale a été annulée.`
            : `Votre appel a été examiné et la décision initiale est maintenue.`) +
          (note ? `\n\nNote du modérateur : ${note}` : "") +
          `\n\nNotre examen interne est terminé. Vous pouvez toujours saisir la justice.`,
      }),
    },
  },
} as const;

/** Builds the two-factor OTP email copy for the given locale. */
export async function otpEmail(
  webOrigin: string,
  otp: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.otp[locale](otp), locale, { otp });
}

/** Builds the email-verification email copy for the given locale. */
export async function verificationEmail(
  webOrigin: string,
  url: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.verify[locale](url), locale, {
    action: { url, label: ACTION_LABELS.verify[locale] },
  });
}

/** Builds the notice to an account's owner when someone signs up again with their address. */
export async function existingAccountEmail(
  webOrigin: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  const signInUrl = new URL("/login", webOrigin).href;
  const resetUrl = new URL("/forgot-password", webOrigin).href;
  return brandedEmail(webOrigin, copy.existingAccount[locale](signInUrl, resetUrl), locale, {
    action: { url: signInUrl, label: ACTION_LABELS.signIn[locale] },
  });
}

/** Builds the password-reset email copy for the given locale. */
export async function passwordResetEmail(
  webOrigin: string,
  url: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.reset[locale](url), locale, {
    action: { url, label: ACTION_LABELS.reset[locale] },
  });
}

/** Step 1 of an address change, to the current confirmed address. */
export async function emailChangeApprovalEmail(
  webOrigin: string,
  url: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.emailChange.approve[locale](url), locale, {
    action: { url, label: ACTION_LABELS.approveEmailChange[locale] },
  });
}

/** The last step of an address change, to the new address. */
export async function emailChangeConfirmationEmail(
  webOrigin: string,
  url: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.emailChange.confirm[locale](url), locale, {
    action: { url, label: ACTION_LABELS.confirmEmailChange[locale] },
  });
}

/** What the new address gets instead of a link when another account already has it. */
export async function emailChangeTakenEmail(
  webOrigin: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.emailChange.taken[locale](), locale);
}

/** The security notice to the address an account just left. */
export async function emailChangedEmail(
  webOrigin: string,
  at: Date,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  const loginsUrl = new URL("/settings/account?tab=security", webOrigin).href;
  return brandedEmail(webOrigin, copy.emailChange.changed[locale](at, loginsUrl), locale, {
    action: { url: loginsUrl, label: ACTION_LABELS.logins[locale] },
  });
}

/** Builds the confirmation sent when an account deletion is requested. */
export async function accountDeletionScheduledEmail(
  webOrigin: string,
  scheduledFor: Date,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  const signInUrl = new URL("/login", webOrigin).href;
  return brandedEmail(
    webOrigin,
    copy.accountDeletion.scheduled[locale]({ scheduledFor, signInUrl }),
    locale,
    { action: { url: signInUrl, label: ACTION_LABELS.keepAccount[locale] } },
  );
}

/** Builds the reminder sent a few days before the purge. */
export async function accountDeletionReminderEmail(
  webOrigin: string,
  scheduledFor: Date,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  const signInUrl = new URL("/login", webOrigin).href;
  return brandedEmail(
    webOrigin,
    copy.accountDeletion.reminder[locale]({ scheduledFor, signInUrl }),
    locale,
    { action: { url: signInUrl, label: ACTION_LABELS.keepAccount[locale] } },
  );
}

/** Builds the notice sent to the account owner when a native app signs in. */
export async function nativeSignInEmail(
  webOrigin: string,
  args: Omit<NativeSignInArgs, "loginsUrl">,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  const loginsUrl = new URL("/settings/account", webOrigin).href;
  return brandedEmail(webOrigin, copy.nativeSignIn[locale]({ ...args, loginsUrl }), locale, {
    action: { url: loginsUrl, label: ACTION_LABELS.logins[locale] },
  });
}

/** Builds the post-removal notice copy — describes the post and links the appeal. */
export async function moderationRemovalEmail(
  webOrigin: string,
  args: RemovalArgs,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.removal[locale](args), locale, {
    action: { url: args.appealUrl, label: ACTION_LABELS.appeal[locale] },
  });
}

/** Builds the post-restored notice copy. */
export async function moderationRestoreEmail(
  webOrigin: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.restore[locale](), locale);
}

/** Builds the suspension notice copy — names the expiry time and links the appeal. */
export async function moderationSuspensionEmail(
  webOrigin: string,
  args: DecisionArgs & { expiresAt: Date },
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.suspension[locale](args), locale, {
    action: { url: args.appealUrl, label: ACTION_LABELS.appeal[locale] },
  });
}

/** Builds the suspension-lifted notice copy. */
export async function moderationUnsuspensionEmail(
  webOrigin: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.unsuspension[locale](), locale);
}

/** Builds the ban notice copy — states the reason and links the appeal. */
export async function moderationBanEmail(
  webOrigin: string,
  args: DecisionArgs,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.ban[locale](args), locale, {
    action: { url: args.appealUrl, label: ACTION_LABELS.appeal[locale] },
  });
}

/** Builds the ban-lifted notice copy. */
export async function moderationUnbanEmail(
  webOrigin: string,
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.unban[locale](), locale);
}

/** Builds the role-change notice copy — the reason is optional (a setRole without one). */
export async function moderationRoleEmail(
  webOrigin: string,
  args: { role: string; reason?: string },
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.role[locale](args), locale);
}

/** Builds the report-resolution notice for reporters — the case's outcome, not the appeal's. */
export async function moderationCaseResolutionEmail(
  webOrigin: string,
  args: { outcome: "actioned" | "dismissed"; note?: string },
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.caseResolution[locale](args), locale);
}

/** Builds the appeal-review notice copy for the given outcome. */
export async function moderationResolutionEmail(
  webOrigin: string,
  args: { outcome: "upheld" | "overturned"; note?: string },
  locale: EmailLocale,
): Promise<Omit<OutgoingEmail, "to">> {
  return brandedEmail(webOrigin, copy.moderation.resolution[locale](args), locale);
}
