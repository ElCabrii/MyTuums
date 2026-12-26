import { WorkerEntrypoint, RpcTarget } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { withRequestDatabase } from "@my-tuums/db/request-database";

/**
 * The provider protocol fixture behind an actual workerd service binding: a
 * native Stream video handle with captions uploaded through a binding call, Email
 * delivery and the translation model. Caption and mail rows land in the same
 * Postgres test database the Workflows use, so the suite reads them with plain
 * SQL like any other table. Never deployed; no external network is used.
 */

interface Env {
  DATABASE_URL: string;
}

class Captions extends RpcTarget {
  constructor(
    private env: Env,
    private uid: string,
  ) {
    super();
  }
  async upload(language: string, input: ReadableStream) {
    const text = await new Response(input).text();
    await withRequestDatabase(this.env.DATABASE_URL, (request) =>
      request.db.execute(
        sql`insert into test_caption (uid, language, body) values (${this.uid}, ${language}, ${text})
            on conflict (uid) do update set language = excluded.language, body = excluded.body`,
      ),
    );
  }
}

class Video extends RpcTarget {
  constructor(
    private env: Env,
    private uid: string,
  ) {
    super();
  }
  async details() {
    // A test can make the next `remaining` status calls for this video fail.
    const outage = await withRequestDatabase(this.env.DATABASE_URL, (request) =>
      request.db.execute(
        sql`update test_stream_outage set remaining = remaining - 1
            where uid = ${this.uid} and remaining > 0 returning uid`,
      ),
    );
    if (outage.rows.length > 0) throw new Error("Synthetic Stream outage");
    // The creator comes from the video row, as the ownership check expects.
    const row = await withRequestDatabase(this.env.DATABASE_URL, (request) =>
      request.db.execute(
        sql`select stream_creator_id as creator from video where stream_uid = ${this.uid}`,
      ),
    );
    return {
      id: this.uid,
      // SAFETY: the query selects exactly one `creator` column; a missing row
      // yields undefined and fails the ownership check upstream.
      creator: (row.rows[0] as { creator: string } | undefined)?.creator,
      requireSignedURLs: true,
      uploaded: "2026-09-10T00:00:00Z",
      readyToStream: true,
      status: { state: "ready" },
      duration: 6,
      input: { width: 640, height: 360 },
    };
  }
  get captions() {
    return new Captions(this.env, this.uid);
  }
}

export default class StreamFixture extends WorkerEntrypoint<Env> {
  video(uid: string) {
    return new Video(this.env, uid);
  }
  async send(message: { to: string; subject: string; text: string }) {
    await withRequestDatabase(this.env.DATABASE_URL, (request) =>
      request.db.execute(
        sql`insert into test_email (recipient, subject, body) values (${message.to}, ${message.subject}, ${message.text})`,
      ),
    );
    return { messageId: crypto.randomUUID() };
  }
  run(model: string, input: { text: string; source_lang: string; target_lang: string }) {
    if (
      model !== "@cf/meta/m2m100-1.2b" ||
      input.source_lang !== "en" ||
      input.target_lang !== "fr"
    )
      throw new Error("Unexpected translation request");
    if (input.text === "A failed description.") throw new Error("Synthetic provider failure");
    return { translated_text: "Explorez un monde fantastique." };
  }
}

type Call = { requestId: string; deadline: string };
const UNAVAILABLE = { ok: false, error: { code: "UNAVAILABLE" } };

/** MyTuums-Gaming behind a real RPC binding: it records each call it answers. */
export class GamingFixture extends WorkerEntrypoint<Env> {
  async unlinkAccount(call: Call, input: { linkId: string }) {
    await withRequestDatabase(this.env.DATABASE_URL, (request) =>
      request.db.execute(
        sql`insert into test_unlink (link_id, deadline) values (${input.linkId}, ${call.deadline})`,
      ),
    );
    return { ok: true, data: { removed: true } };
  }

  /** A test can make the next `remaining` calls of one method fail, as for Stream. */
  async #isDown(method: string) {
    const outage = await withRequestDatabase(this.env.DATABASE_URL, (request) =>
      request.db.execute(
        sql`update test_stream_outage set remaining = remaining - 1
            where uid = ${method} and remaining > 0 returning uid`,
      ),
    );
    return outage.rows.length > 0;
  }

  /** Two links, one on each page, that MyTuums does not hold; and one that opted out. */
  async reconcileLinks(_call: Call, { cursor }: { cursor?: string }) {
    if (await this.#isDown("reconcileLinks")) return UNAVAILABLE;
    const linkIds = [cursor ? "OrphanOnPage0002" : "OrphanOnPage0001"];
    const endedLinkIds = cursor ? ["OptedOutPlayer01"] : [];
    return { ok: true, data: { linkIds, endedLinkIds, nextCursor: cursor ? null : linkIds[0] } };
  }

  /** It already applied revision 7 of every link. */
  async updateLinkPreferences(_call: Call, { linkRevision }: { linkRevision: number }) {
    if (await this.#isDown("updateLinkPreferences")) return UNAVAILABLE;
    return { ok: true, data: { appliedRevision: Math.max(7, linkRevision) } };
  }
}
