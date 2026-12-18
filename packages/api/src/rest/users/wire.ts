import type { Context } from "../../context.js";
import type { getProfileByUsername, listFollowers, listFollowRequests } from "../../users.js";

/** The caller's own account: every session-user field named, its dates as ISO text. */
type SessionUser = NonNullable<Context["session"]>["user"];

export function wireMe(user: SessionUser) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerified,
    image: user.image ?? null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
    username: user.username ?? null,
    displayUsername: user.displayUsername ?? null,
    role: user.role ?? null,
    banned: user.banned ?? null,
    banReason: user.banReason ?? null,
    banExpires: user.banExpires?.toISOString() ?? null,
    twoFactorEnabled: user.twoFactorEnabled ?? null,
    lastLoginMethod: user.lastLoginMethod ?? null,
    dateOfBirth: user.dateOfBirth?.toISOString() ?? null,
    bio: user.bio ?? null,
    bannerImage: user.bannerImage ?? null,
    imageOriginal: user.imageOriginal ?? null,
    bannerImageOriginal: user.bannerImageOriginal ?? null,
    themePreference: user.themePreference ?? null,
    localePreference: user.localePreference ?? null,
    legalAcceptedAt: user.legalAcceptedAt?.toISOString() ?? null,
    legalVersion: user.legalVersion ?? null,
    isPrivate: user.isPrivate ?? null,
  };
}

type Profile = Awaited<ReturnType<typeof getProfileByUsername>>;
type FollowListUser = Awaited<ReturnType<typeof listFollowers>>["items"][number];
type FollowRequestUser = Awaited<ReturnType<typeof listFollowRequests>>["items"][number];

/** One profile, every public projection field named, its dates as ISO text. */
export function wireProfile(profile: Profile) {
  return {
    id: profile.id,
    name: profile.name,
    username: profile.username,
    displayUsername: profile.displayUsername,
    image: profile.image,
    bio: profile.bio,
    bannerImage: profile.bannerImage,
    createdAt: profile.createdAt.toISOString(),
    isPrivate: profile.isPrivate,
    followerCount: profile.followerCount,
    followingCount: profile.followingCount,
    viewerIsFollowing: profile.viewerIsFollowing,
    hasRequested: profile.hasRequested,
    suspended: profile.suspended,
    badges: profile.badges,
  };
}

export function wireFollowListUser(item: FollowListUser) {
  return {
    id: item.id,
    name: item.name,
    username: item.username,
    displayUsername: item.displayUsername,
    image: item.image,
    bio: item.bio,
    bannerImage: item.bannerImage,
    createdAt: item.createdAt.toISOString(),
    isPrivate: item.isPrivate,
    followedAt: item.followedAt.toISOString(),
    viewerIsFollowing: item.viewerIsFollowing,
    hasRequested: item.hasRequested,
  };
}

export function wireFollowRequestUser(item: FollowRequestUser) {
  return {
    id: item.id,
    name: item.name,
    username: item.username,
    displayUsername: item.displayUsername,
    image: item.image,
    bio: item.bio,
    bannerImage: item.bannerImage,
    createdAt: item.createdAt.toISOString(),
    isPrivate: item.isPrivate,
    requestedAt: item.requestedAt.toISOString(),
    viewerIsFollowing: item.viewerIsFollowing,
    hasRequested: item.hasRequested,
  };
}
