import type pg from "pg";

/**
 * node-postgres sends a query with parameters as five messages (Parse, Bind,
 * Describe, Execute, Sync) and corks the socket so they leave as one packet.
 * In Workers it uses pg-cloudflare's socket, which has no `cork`, so each
 * message is a separate write. Measured on preview (2026-12-06): every query
 * with parameters then waited about 40 ms (Nagle's algorithm meeting the
 * server's delayed ACK), 45 ms instead of 3 ms per query through PlanetScale's
 * PgBouncer. This adds the missing cork: writes made while corked are joined
 * and sent once on uncork.
 */
export interface CorkableSocket {
  write(chunk: Uint8Array | string, encoding?: BufferEncoding, callback?: () => void): boolean;
  destroy(error?: Error): this;
  emit(event: "close"): boolean;
  cork?: () => void;
  uncork?: () => void;
}

export function addCork<T extends CorkableSocket>(socket: T): T {
  if (socket.cork && socket.uncork) return socket;
  const write = socket.write.bind(socket);
  let held: { chunks: Uint8Array[]; callbacks: (() => void)[] } | null = null;
  socket.cork = () => {
    held ??= { chunks: [], callbacks: [] };
  };
  socket.uncork = () => {
    const batch = held;
    held = null;
    if (!batch || batch.chunks.length === 0) return;
    write(Buffer.concat(batch.chunks), undefined, () => {
      for (const callback of batch.callbacks) callback();
    });
  };
  socket.write = (chunk, encoding, callback) => {
    if (!held) return write(chunk, encoding, callback);
    held.chunks.push(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk, encoding));
    if (callback) held.callbacks.push(callback);
    return true;
  };
  return socket;
}

/**
 * node-postgres gives up on a connection by destroying its socket, then waits for
 * "close". pg-cloudflare's socket says so only once TCP and TLS are up, which may be
 * never, so this says it at once. node-postgres listens for the first "close" alone.
 */
function closeOnDestroy(socket: CorkableSocket): void {
  const destroy = socket.destroy.bind(socket);
  socket.destroy = (error) => {
    queueMicrotask(() => socket.emit("close"));
    return destroy(error);
  };
}

/**
 * Prepare a node-postgres client's socket. The client creates its socket in its
 * constructor and keeps the same object through TLS (pg-cloudflare upgrades it in
 * place), so this runs once, before connect. A socket that already corks, like
 * Node's, keeps its own cork.
 */
export function corkClientSocket(client: pg.Client): void {
  const socket = client.connection.stream;
  // Apart from the cork: a pg-cloudflare that learns to cork may still close too late.
  closeOnDestroy(socket);
  addCork(socket);
}
