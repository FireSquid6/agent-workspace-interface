import { createConnection } from "node:net";
import type { Session } from "../session";
import type { Bounds } from "./linux-desktop";

type SwayWindowEvent = { change: string; container: {
  id: number; name?: string; app_id?: string; pid?: number;
  rect: Bounds; focused: boolean; fullscreen_mode?: number;
} };

const magic = Buffer.from("i3-ipc");
const headerSize = 14;
const subscribe = 2;
const windowEvent = 0x80000003;
const maxPayload = 16 * 1024 * 1024;

export function swayFrame(kind: number, body: string) {
  const payload = Buffer.from(body);
  const header = Buffer.alloc(headerSize);
  magic.copy(header);
  header.writeUInt32LE(payload.length, 6);
  header.writeUInt32LE(kind, 10);
  return Buffer.concat([header, payload]);
}

export function swayFrames(receive: (kind: number, body: unknown) => void) {
  let pending: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= headerSize) {
      const length = pending.readUInt32LE(6);
      if (length > maxPayload || !pending.subarray(0, magic.length).equals(magic)) {
        throw new Error("Invalid Sway IPC frame");
      }
      if (pending.length < headerSize + length) break;
      const kind = pending.readUInt32LE(10);
      const body = JSON.parse(pending.toString("utf8", headerSize, headerSize + length));
      pending = pending.subarray(headerSize + length);
      receive(kind, body);
    }
  };
}

export function windowEvents(
  session: Session, onEvent: (event: SwayWindowEvent) => void, onError: (error: Error) => void,
) {
  if (!session.env.SWAYSOCK) throw new Error("Sway socket unavailable");
  const socket = createConnection(session.env.SWAYSOCK);
  const ready = Promise.withResolvers<void>();
  let acknowledged = false;
  let closing = false;
  const timeout = setTimeout(() => socket.destroy(new Error("Sway subscription timed out")), 5000);
  const read = swayFrames((kind, body) => {
    if (!acknowledged) {
      if (kind !== subscribe || !(body as { success?: boolean } | null)?.success) {
        throw new Error("Sway subscription rejected");
      }
      acknowledged = true;
      clearTimeout(timeout);
      ready.resolve();
    } else if (kind === windowEvent) onEvent(body as SwayWindowEvent);
  });
  socket.once("connect", () => socket.write(swayFrame(subscribe, '["window"]')));
  socket.on("data", chunk => {
    try { read(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); }
    catch (error) { socket.destroy(error as Error); }
  });

  socket.on("error", error => {
    if (acknowledged) onError(error);
    else ready.reject(error);
  });

  socket.once("close", hadError => {
    clearTimeout(timeout);
    if (hadError || closing) return;
    const error = new Error("Sway subscription closed");
    if (!acknowledged) ready.reject(error);
    else onError(error);
  });
  return { ready: ready.promise, close: () => {
    closing = true;
    if (!acknowledged) ready.reject(new Error("Sway subscription closed before acknowledgment"));
    socket.destroy();
  } };
}
