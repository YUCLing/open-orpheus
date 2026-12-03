import { afterAll, expect, test } from "vitest";

import { DbusClient, MediaSession } from "../index.js";

/**
 * The client can only be exercised against a session bus, so these tests skip
 * on machines that have none.
 */
const serial = process.env.DBUS_SESSION_BUS_ADDRESS ? test : test.skip;

/** The bus itself implements a handful of well-known methods and properties. */
const BUS = {
  destination: "org.freedesktop.DBus",
  path: "/org/freedesktop/DBus",
  interfaceName: "org.freedesktop.DBus",
};

const OBJECT_PATH = "/org/mpris/MediaPlayer2";
const PLAYER_INTERFACE = "org.mpris.MediaPlayer2.Player";

let counter = 0;
const clients: DbusClient[] = [];
const sessions: MediaSession[] = [];
const subscriptions: Array<{ unsubscribe(): void }> = [];

function newClient(): DbusClient {
  const client = new DbusClient("session");
  clients.push(client);
  return client;
}

/** A fresh media session; each test owns its own well-known bus name. */
function newSession(): { session: MediaSession; destination: string } {
  const name = `open.orpheus.dbus.client.p${process.pid}.t${counter++}`;
  const session = new MediaSession(name, "Open Orpheus Test", "open-orpheus");
  sessions.push(session);
  return { session, destination: `org.mpris.MediaPlayer2.${name}` };
}

/** A unique, well-formed well-known bus name. */
function newBusName(): string {
  return `open.orpheus.dbus.client.p${process.pid}.t${counter++}`;
}

/** Resolve with the rejection reason, or fail if the promise fulfils. */
async function rejects(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// A registered event handler keeps the process alive through its native
// threadsafe function; drop them all so Vitest can exit.
afterAll(async () => {
  for (const subscription of subscriptions) subscription.unsubscribe();
  for (const session of sessions) session.setEventHandler(null);
  await Promise.all(clients.map((client) => client.disconnect()));
});

/** Wait until `predicate` holds, failing if it never does. */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a signal");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

serial("calls methods and decodes their replies", async () => {
  const client = newClient();

  const id = await client.call({ ...BUS, method: "GetId" });
  expect(id.signature).toBe("s");
  expect(id.body.length).toBe(1);
  expect(typeof id.body[0]).toBe("string");
  expect((id.body[0] as string).length).toBeGreaterThan(0);

  const hasOwner = await client.call({
    ...BUS,
    method: "NameHasOwner",
    signature: "s",
    body: ["org.freedesktop.DBus"],
  });
  expect(hasOwner.signature).toBe("b");
  expect(hasOwner.body[0]).toBe(true);

  const names = await client.call({ ...BUS, method: "ListNames" });
  expect(names.signature).toBe("as");
  expect(Array.isArray(names.body[0])).toBe(true);
  expect(names.body[0] as string[]).toContain("org.freedesktop.DBus");
});

serial("decodes integers as numbers and fds as null", async () => {
  const client = newClient();

  const pid = await client.call({
    ...BUS,
    method: "GetConnectionUnixProcessID",
    signature: "s",
    body: ["org.freedesktop.DBus"],
  });
  expect(pid.signature).toBe("u");
  expect(pid.body.length).toBe(1);
  expect(typeof pid.body[0]).toBe("number");
  expect(pid.body[0] as number).toBeGreaterThan(0);
});

serial("unwraps variants in dictionaries", async () => {
  const client = newClient();

  const credentials = await client.call({
    ...BUS,
    method: "GetConnectionCredentials",
    signature: "s",
    body: ["org.freedesktop.DBus"],
  });
  expect(credentials.signature).toBe("a{sv}");

  const dict = credentials.body[0] as Record<string, { signature: string; value: unknown }>;
  expect(dict.ProcessID.signature).toBe("u");
  expect(typeof dict.ProcessID.value).toBe("number");
  // Where the bus reports an fd handle (`ProcessFD`), it cannot cross the
  // boundary and is decoded as null rather than failing the whole reply.
  if (dict.ProcessFD) expect(dict.ProcessFD.value).toBeNull();
});

serial("reads and writes properties", async () => {
  const client = newClient();

  const interfaces = await client.getProperty({ ...BUS, name: "Interfaces" });
  expect(interfaces.signature).toBe("as");
  expect(Array.isArray(interfaces.value)).toBe(true);

  // `Interfaces` is read-only, so the bus rejects the write and the error
  // travels back with its D-Bus name intact.
  const error = await rejects(
    client.setProperty({
      ...BUS,
      name: "Interfaces",
      signature: "as",
      value: [],
    })
  );
  expect(errorText(error)).toMatch(/org\.freedesktop\.DBus\.Error\.PropertyReadOnly/);
});

serial("rejects invalid calls", async () => {
  const client = newClient();

  const unknown = await rejects(client.call({ ...BUS, method: "Nope" }));
  expect(errorText(unknown)).toMatch(/org\.freedesktop\.DBus\.Error\.UnknownMethod/);

  const signature = await rejects(
    client.call({ ...BUS, method: "NameHasOwner", signature: "z", body: ["x"] })
  );
  expect(errorText(signature)).toMatch(/invalid D-Bus signature/);

  const arity = await rejects(client.call({ ...BUS, method: "NameHasOwner", signature: "s" }));
  expect(errorText(arity)).toMatch(/expects 1 argument/);

  const type = await rejects(
    client.call({ ...BUS, method: "NameHasOwner", signature: "s", body: [1] })
  );
  expect(errorText(type)).toMatch(/argument 0/);
});

serial("rejects a subscription with an invalid match", async () => {
  const client = newClient();

  const error = await rejects(client.subscribe({ sender: "not a bus name" }, () => {}));
  expect(errorText(error)).toMatch(/invalid signal sender/);
});

serial("delivers matching signals until unsubscribed", async () => {
  const client = newClient();
  const name = newBusName();
  const seen: string[] = [];

  const subscription = await client.subscribe(
    {
      sender: "org.freedesktop.DBus",
      interfaceName: "org.freedesktop.DBus",
      member: "NameOwnerChanged",
    },
    (_error, signal) => {
      seen.push(signal.body[0] as string);
    }
  );
  subscriptions.push(subscription);
  expect(subscription.active).toBe(true);

  await client.call({
    ...BUS,
    method: "RequestName",
    signature: "su",
    body: [name, 0],
  });
  await waitFor(() => seen.includes(name));
  expect(seen).toContain(name);

  subscription.unsubscribe();
  subscription.unsubscribe(); // idempotent
  expect(subscription.active).toBe(false);

  await client.call({
    ...BUS,
    method: "ReleaseName",
    signature: "s",
    body: [name],
  });
});

serial("drives the MPRIS server from the client", async () => {
  const client = newClient();
  const { session, destination } = newSession();
  const events: string[] = [];
  session.setEventHandler((_error, event) => {
    events.push(event.type);
  });

  const volume = await client.getProperty({
    destination,
    path: OBJECT_PATH,
    interfaceName: PLAYER_INTERFACE,
    name: "Volume",
  });
  expect(volume.signature).toBe("d");
  expect(volume.value).toBe(1);

  await client.call({
    destination,
    path: OBJECT_PATH,
    interfaceName: PLAYER_INTERFACE,
    method: "Play",
  });
  expect(events).toEqual(["Play"]);

  session.setEventHandler(async (_error, event) => {
    if (event.type === "SetVolume") await session.setVolume(event.volume);
  });
  await client.setProperty({
    destination,
    path: OBJECT_PATH,
    interfaceName: PLAYER_INTERFACE,
    name: "Volume",
    signature: "d",
    value: 0.25,
  });

  const updated = await client.getProperty({
    destination,
    path: OBJECT_PATH,
    interfaceName: PLAYER_INTERFACE,
    name: "Volume",
  });
  expect(updated.value).toBe(0.25);
});
