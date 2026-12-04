import { e2eStore } from "./platform.js";
import * as d1 from "./db-d1.js";
import * as pg from "./db-pg.js";

/**
 * The fixture database helpers. Both stores implement the same names and
 * arguments; `E2E_DATABASE=d1` selects D1 and anything else Postgres, so no
 * spec or fixture changes.
 */
const impl = e2eStore === "d1" ? d1 : pg;

export type CreateUserInput = d1.CreateUserInput;
export type CreatedUser = d1.CreatedUser;
export type SeededPost = d1.SeededPost;

export const createUser = impl.createUser;
export const markEmailVerified = impl.markEmailVerified;
export const clearUsername = impl.clearUsername;
export const clearDateOfBirth = impl.clearDateOfBirth;
export const clearLegalConsent = impl.clearLegalConsent;
export const getUserId = impl.getUserId;
export const emailVerificationLinkFor = impl.emailVerificationLinkFor;
export const passwordResetTokenFor = impl.passwordResetTokenFor;
export const seedPosts = impl.seedPosts;
export const seedReply = impl.seedReply;
export const seedFollow = impl.seedFollow;
export const seedLike = impl.seedLike;
export const seedRepost = impl.seedRepost;
export const seedReport = impl.seedReport;
export const deleteReport = impl.deleteReport;
export const deleteConversationBetween = impl.deleteConversationBetween;
export const setUserRole = impl.setUserRole;
export const expireNotificationDamperWindow = impl.expireNotificationDamperWindow;
export const truncateAll = impl.truncateAll;
