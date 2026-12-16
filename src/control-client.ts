import { createConnection, type Socket } from "node:net";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, processes, signalOwned, status } from "./backends/linux";
import type { Session } from "./session";

declare const ADM_COMPILED: boolean;
export const maxLine = 1024 * 1024;
export type ControlEndpoint = { protocol: "jsonrpc-2.0"; framing: "ndjson"; transport: "unix"; socket: string };

export function jsonLines(receive: (line: string) => void) {
  let pending = "";
  return (data: string | Buffer) => {
    const parts = data.toString().split("\n");
    pending += parts.shift()!;
    for (const part of parts) {
      if (Buffer.byteLength(pending) > maxLine) throw new Error("Control frame too large");
      receive(pending);
      pending = part;
    }
    if (Buffer.byteLength(pending) > maxLine) throw new Error("Control frame too large");
  };
}

export function controlPath(session: Session) { return join(session.dir, "run", "control.sock"); }

async function endpointUp(path: string) {
  return new Promise<boolean>((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(1500, () => socket.destroy(new Error("Control socket probe timed out")));
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
  });
}

// Caller holds the session lock while starting/reusing the service.
export async function ensureControl(session: Session): Promise<ControlEndpoint> {
  if (session.backend === "tart") throw new Error("Persistent control is unavailable for Tart guests");
  const socket = controlPath(session);
  const endpoint = { protocol: "jsonrpc-2.0", framing: "ndjson", transport: "unix", socket } as const;
  if (await endpointUp(socket)) return endpoint;
  await status(session);
  await rm(socket, { force: true });
  const executable = [process.execPath];
  if (typeof ADM_COMPILED === "undefined") executable.push(fileURLToPath(new URL("./cli.ts", import.meta.url)));
  const pid = await launch([...executable, "--internal-control", session.id], session, "control.log", {
    ...session.env, ADM_RUNTIME_DIR: dirname(session.dir),
  });
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await endpointUp(socket)) return endpoint;
      if (!processes(session.token).includes(pid)) break;
      await Bun.sleep(20);
    }
    throw new Error("Control service failed to start; see adm logs SESSION control");
  } catch (error) {
    signalOwned(pid, session.token, 15);
    throw error;
  }
}

export class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export class ControlClient {
  private socket: Socket;
  private next = 1;
  private pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
  private disconnected?: Error;

  constructor(path: string, onEvent?: (method: string, params: any) => void) {
    this.socket = createConnection(path);
    this.socket.setEncoding("utf8");
    const frame = jsonLines(line => {
      const response = JSON.parse(line);
      if (response.jsonrpc !== "2.0") throw new Error("Unknown control protocol version");
      if (typeof response.method === "string") { onEvent?.(response.method, response.params); return; }
      const pending = this.pending.get(response.id);
      if (!pending) throw new Error("Unknown control response ID");
      this.pending.delete(response.id);
      if (response.error) pending.reject(new RpcError(response.error.code, response.error.message));
      else pending.resolve(response.result);
    });
    this.socket.on("data", data => {
      try { frame(data); } catch (error) { this.socket.destroy(error as Error); }
    });
    this.socket.on("error", error => this.disconnect(error));
    this.socket.on("close", () => this.disconnect(new Error("Control socket closed")));
  }

  private disconnect(error: Error) {
    this.disconnected ??= error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  async call<T = unknown>(method: string, params = {}): Promise<T> {
    if (this.disconnected) throw this.disconnected;
    const id = this.next++;
    const message = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    if (Buffer.byteLength(message) > maxLine) throw new Error("Control request too large");
    const pending = Promise.withResolvers<unknown>();
    this.pending.set(id, pending);
    this.socket.write(message);
    return pending.promise as Promise<T>;
  }

  close() { this.socket.destroy(); }
}

export async function callControl(endpoint: ControlEndpoint, method: string, params = {}) {
  const client = new ControlClient(endpoint.socket);
  try { return await client.call(method, params); }
  finally { client.close(); }
}
