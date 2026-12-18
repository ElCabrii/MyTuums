import { z } from "zod";
import { isoDateTime } from "./schema.js";

/**
 * The one user card every surface shows beside a person (`userCardColumns`):
 * id, name, handle, display handle and avatar. `publicUserSchema` adds the
 * public profile columns (`publicUserColumns`) on top, in the same order, so
 * an area's card is this card plus its own fields.
 */
export const userCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
});

export const publicUserSchema = userCardSchema.extend({
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
});

/** The row fields a card reads; `name` stays generic for the preview's nullable name. */
type CardRow<Name extends string | null> = {
  id: string;
  name: Name;
  username: string | null;
  displayUsername: string | null;
  image: string | null;
};

export function wireUserCard<Name extends string | null>(user: CardRow<Name>) {
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    displayUsername: user.displayUsername,
    image: user.image,
  };
}

export function wirePublicUser<Name extends string | null>(
  user: CardRow<Name> & {
    bio: string | null;
    bannerImage: string | null;
    createdAt: Date;
    isPrivate: boolean | null;
  },
) {
  return {
    ...wireUserCard(user),
    bio: user.bio,
    bannerImage: user.bannerImage,
    createdAt: user.createdAt.toISOString(),
    isPrivate: user.isPrivate,
  };
}
