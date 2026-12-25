import assert from "node:assert/strict";
import { test } from "node:test";
import { Socket } from "node:net";
import { Duplex } from "node:stream";
import pg from "pg";
import { addCork, corkClientSocket, type CorkableSocket } from "./socket-cork.js";

function fakeSocket(): CorkableSocket & { writes: Uint8Array[] } {
  const writes: Uint8Array[] = [];
  return {
    writes,
    write(chunk: Uint8Array | string, _encoding?: BufferEncoding, callback?: () => void): boolean {
      writes.push(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk));
      callback?.();
      return true;
    },
    destroy() {
      return this;
    },
    emit: () => true,
  };
}

void test("a corked socket sends the held messages as one write", () => {
  const socket = fakeSocket();
  const corkable = addCork(socket);
  corkable.cork?.();
  for (const part of ["P", "B", "D", "E", "S"]) socket.write(Buffer.from(part));
  assert.equal(socket.writes.length, 0, "nothing leaves while corked");
  corkable.uncork?.();
  assert.equal(socket.writes.length, 1);
  assert.equal(Buffer.from(socket.writes[0] ?? []).toString(), "PBDES");
});

// request-database.ts corks around BEGIN and a statement that corks its own messages.
void test("a cork inside a cork still sends one write", () => {
  const socket = fakeSocket();
  addCork(socket);
  socket.cork?.();
  socket.write(Buffer.from("begin,"));
  socket.cork?.();
  socket.write(Buffer.from("statement"));
  socket.uncork?.();
  socket.uncork?.();
  assert.deepEqual(
    socket.writes.map((bytes) => Buffer.from(bytes).toString()),
    ["begin,statement"],
  );
});

void test("writes outside a cork pass straight through, and callbacks still run", () => {
  const socket = fakeSocket();
  addCork(socket);
  let called = 0;
  socket.write(Buffer.from("Q"), undefined, () => (called += 1));
  assert.equal(socket.writes.length, 1);
  assert.equal(called, 1);

  socket.cork?.();
  socket.write(Buffer.from("a"), undefined, () => (called += 1));
  socket.write("b", "utf8", () => (called += 1));
  assert.equal(called, 1, "held callbacks wait for the real write");
  socket.uncork?.();
  assert.equal(called, 3);
  assert.equal(Buffer.from(socket.writes[1] ?? []).toString(), "ab");
});

void test("an empty cork writes nothing, and a socket that can cork is left alone", () => {
  const socket = fakeSocket();
  addCork(socket);
  socket.cork?.();
  socket.uncork?.();
  assert.equal(socket.writes.length, 0);

  const cork = () => {};
  const native = { ...fakeSocket(), cork, uncork: () => {} };
  addCork(native);
  assert.equal(native.cork, cork, "Node sockets already cork");
});

void test("a node-postgres client in Node keeps its own corking socket", () => {
  const client = new pg.Client({});
  corkClientSocket(client);
  assert.ok(client.connection.stream instanceof Socket);
  assert.ok(!Object.hasOwn(client.connection.stream, "cork"), "a Node socket keeps its own cork");
});

// Like pg-cloudflare's socket while TCP or TLS gets no answer: `destroy` ends in no "close".
for (const [name, corks] of [
  ["has no cork", { cork: undefined, uncork: undefined }],
  // As a later pg-cloudflare may. A `Duplex` brings its own.
  ["can cork", {}],
] as const)
  void test(`node-postgres gives up in time on a socket that never opens and ${name}`, async () => {
    const socket = Object.assign(new Duplex(), corks, {
      connect() {},
      setNoDelay() {},
      destroy() {
        return this;
      },
    });
    const client = new pg.Client({ stream: () => socket, connectionTimeoutMillis: 20 });
    corkClientSocket(client);
    await assert.rejects(client.connect(), /terminated/);
    await client.end();
  });
