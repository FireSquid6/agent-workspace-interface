import { createServer, type Socket } from "node:net";
import { basename, isAbsolute } from "node:path";
import { buttons, InputSeat } from "./backends/linux-input";
import { windowEvents } from "./backends/sway-events";
import { controlPath, jsonLines, maxLine, RpcError } from "./control-client";
import type { Session } from "./session";
import * as workspace from "./workspace";
import { stream } from "./view";

const ok = { ok: true };
const latched = {};
const states = ["up", "down"] as const;
const invalid = (message: string): never => { throw new RpcError(-32602, message); };
const integer = (min: number, max: number) => (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : invalid(`Expected integer ${min}–${max}`);
const string = (max: number) => (value: unknown) =>
  typeof value === "string" && value.length <= max && !value.includes("\0") ? value : invalid(`Expected string up to ${max} characters without NUL`);
const absolute = (value: unknown) => {
  const path = string(4096)(value);
  return isAbsolute(path) ? path : invalid("Expected absolute path");
};
const oneOf = <T extends string>(values: readonly T[]) => (value: unknown) => {
  if (typeof value !== "string" || !values.includes(value as T)) return invalid(`Expected ${values.join(", ")}`);
  return value as T;
};
const optional = <T>(rule: Rule<T>) => (value: unknown) => value === undefined ? undefined : rule(value);
const array = <T>(rule: Rule<T>, max: number) => (value: unknown) => {
  if (!Array.isArray(value) || value.length > max) return invalid(`Expected array up to ${max} elements`);
  return value.map(rule);
};
const pixel = integer(0, 8191);
const id = integer(1, Number.MAX_SAFE_INTEGER);
const latchMode = { cliToken: optional(string(64)) };
const xy = { x: pixel, y: pixel, ...latchMode };
const text = { text: string(262144) };
const button = optional(oneOf(buttons));
function owner(session: Session, peer: Peer, cliToken?: string) {
  if (cliToken === undefined) return peer;
  if (cliToken !== session.token) return invalid("Invalid local CLI input owner");
  return latched;
}

type Rule<T> = (value: unknown) => T;
type Shape = Record<string, Rule<unknown>>;
type Values<S extends Shape> = { [K in keyof S]: ReturnType<S[K]> };
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
type Context = { session: Session; seat: InputSeat; peer: Peer };
type Peer = {
  signal: AbortSignal; subscribe(session: Session): Promise<void>; unsubscribe(): void;
};

function method<S extends Shape>(shape: S, action: (context: Context, params: Values<S>) => unknown) {
  return (context: Context, params: unknown) => {
    if (!record(params)) return invalid("Expected object params");
    for (const key of Object.keys(params)) if (!Object.hasOwn(shape, key)) return invalid(`Unknown param ${key}`);
    const parsed = Object.fromEntries(Object.entries(shape).map(([key, rule]) => [key, rule(params[key])])) as Values<S>;
    return action(context, parsed);
  };
}

function requireSeat(session: Session) {
  if (!session.inputVersion) throw new Error("Held input and gestures require a new session with the current input helper");
}

const methods = new Map(Object.entries({
  "session.info": method({}, ({ session }) => workspace.info(session)),
  "session.resize": method({ width: integer(1, 8192), height: integer(1, 8192) }, ({ session }, size) => workspace.resize(session, size)),
  "session.stream": method({}, ({ session }) => stream(session)),
  "session.exec": method({ argv: array(string(131072), 512), cwd: optional(absolute) }, async ({ session }, { argv, cwd }) => ({
    pid: await workspace.exec(session, argv, cwd),
  })),
  "session.screenshot": method({ path: absolute }, async ({ session }, { path }) => {
    await workspace.screenshot(session, path);
    return { path };
  }),
  "session.processes": method({}, ({ session }) => workspace.processList(session)),
  "session.logs": method({ log: optional(string(32)), bytes: optional(integer(1, 1048576)) },
    ({ session }, { log, bytes }) => workspace.logTail(session, log, bytes)),
  "clipboard.read": method({}, ({ session }) => workspace.clipboard(session, "read")),
  "clipboard.clear": method({}, ({ session }) => workspace.clipboard(session, "clear")),
  "clipboard.write": method(text, ({ session }, { text }) => workspace.clipboard(session, "write", text)),
  "accessibility.snapshot": method({}, ({ session }) => workspace.accessibility(session, "snapshot")),
  "accessibility.inspect": method({ ref: string(4096) }, ({ session }, { ref }) => workspace.accessibility(session, "inspect", ref)),
  "accessibility.click": method({ ref: string(4096) }, ({ session }, { ref }) => workspace.accessibility(session, "click", ref)),
  "accessibility.fill": method({ ref: string(4096), ...text },
    ({ session }, { ref, text }) => workspace.accessibility(session, "fill", ref, text)),
  "window.list": method({}, ({ session }) => workspace.windows(session)),
  "window.action": method({ id, action: oneOf(workspace.windowActions), values: optional(array(integer(0, 8192), 2)) },
    ({ session }, { id, action, values }) => workspace.windowAction(session, id, action, values)),
  "window.capture": method({ id, path: absolute }, ({ session }, { id, path }) => workspace.windowScreenshot(session, id, path)),
  "window.wait": method({ id: optional(id), pid: optional(id), appId: optional(string(4096)), title: optional(string(4096)),
    timeout: optional(integer(1, 300000)) },
    ({ session, peer }, { timeout, ...match }) => workspace.waitWindow(session, match, timeout, peer.signal)),
  "window.subscribe": method({}, async ({ peer, session }) => { await peer.subscribe(session); return ok; }),
  "window.unsubscribe": method({}, ({ peer }) => { peer.unsubscribe(); return ok; }),
  "input.move": method(xy, async ({ session, seat, peer }, { x, y, cliToken }) => {
    requireSeat(session);
    await seat.move(owner(session, peer, cliToken), session, x, y);
    return ok;
  }),
  "input.click": method({ ...xy, button, count: optional(integer(1, 2)) },
    async ({ session, seat, peer }, { x, y, button, count, cliToken }) => {
      const source = owner(session, peer, cliToken);
      if (!session.inputVersion && (count ?? 1) === 1) await workspace.click(session, String(x), String(y), button);
      else { requireSeat(session); await seat.click(source, session, x, y, button, count); }
      return ok;
    }),
  "input.drag": method({ ...xy, toX: pixel, toY: pixel, button },
    async ({ session, seat, peer }, { x, y, toX, toY, button, cliToken }) => {
      requireSeat(session);
      await seat.drag(owner(session, peer, cliToken), session, x, y, toX, toY, button);
      return ok;
    }),
  "input.scroll": method({ dx: integer(-120, 120), dy: integer(-120, 120), ...latchMode },
    async ({ session, seat, peer }, { dx, dy, cliToken }) => {
      requireSeat(session);
      await seat.scroll(owner(session, peer, cliToken), dx, dy);
      return ok;
    }),
  "input.button": method({ button: oneOf(buttons), state: oneOf(states), ...latchMode },
    async ({ session, seat, peer }, params) => {
      requireSeat(session);
      await seat.button(owner(session, peer, params.cliToken), params.button, params.state);
      return ok;
    }),
  "input.key": method({ chord: string(128), ...latchMode }, async ({ session, seat, peer }, { chord, cliToken }) => {
    await seat.key(owner(session, peer, cliToken), session, chord);
    return ok;
  }),
  "input.keyState": method({ key: string(64), state: oneOf(states), ...latchMode },
    async ({ session, seat, peer }, params) => {
      requireSeat(session);
      await seat.keyState(owner(session, peer, params.cliToken), params.key, params.state);
      return ok;
    }),
  "input.type": method(text, async ({ session, seat, peer }, { text }) => {
    await seat.type(peer, session, text);
    return ok;
  }),
  "input.release": method(latchMode, async ({ session, seat, peer }, { cliToken }) => {
    await seat.release(owner(session, peer, cliToken));
    return ok;
  }),
}));

function serial() {
  let tail = Promise.resolve<unknown>(undefined);
  return <T>(action: () => Promise<T>) => {
    const next = tail.then(action, action);
    tail = next;
    return next;
  };
}

function connection(socket: Socket, session: Session, seat: InputSeat, enqueue: ReturnType<typeof serial>) {
  const disconnect = new AbortController();
  let subscription: ReturnType<typeof windowEvents> | undefined;
  let live = false;
  let buffered: unknown[] = [];
  let inflight = 0;
  const send = (frame: object) => {
    if (socket.destroyed) return;
    const line = `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`;
    if (Buffer.byteLength(line) + socket.writableLength > maxLine) socket.destroy(new Error("Control response backlog too large"));
    else socket.write(line);
  };
  const notification = (method: string, params: unknown) => send({ method, params });
  const peer: Peer = {
    signal: disconnect.signal,
    async subscribe(current) {
      if (subscription) return;
      subscription = windowEvents(current, event => {
        if (!event?.container || typeof event.change !== "string") return;
        const params = { change: event.change, window: { id: event.container.id, title: event.container.name ?? "",
          appId: event.container.app_id ?? null, pid: event.container.pid ?? null, bounds: event.container.rect,
          focused: event.container.focused, fullscreen: Boolean(event.container.fullscreen_mode) } };
        if (live) notification("window.event", params);
        else if (buffered.length < 128) buffered.push(params);
        else socket.destroy(new Error("Window subscription backlog too large"));
      }, error => { peer.unsubscribe(); notification("window.error", { message: error.message }); });
      try { await subscription.ready; }
      catch (error) { peer.unsubscribe(); throw error; }
    },
    unsubscribe() {
      subscription?.close();
      subscription = undefined;
      buffered = [];
      live = false;
    },
  };
  const respondError = (id: unknown, code: number, message: string) => send({ id, error: { code, message } });
  async function receive(line: string) {
    let request: unknown;
    try { request = JSON.parse(line); } catch { respondError(null, -32700, "Invalid JSON"); return; }
    if (!record(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" ||
        !((typeof request.id === "number" && Number.isSafeInteger(request.id)) ||
        (typeof request.id === "string" && request.id.length <= 128))) {
      respondError(null, -32600, "Expected a JSON-RPC 2.0 request with an integer or string ID");
      return;
    }
    const { method, id, params = {} } = request;
    const handler = methods.get(method);
    if (!handler) { respondError(id, -32601, "Unknown method"); return; }
    try {
      const invoke = async (current: Session) => {
        disconnect.signal.throwIfAborted();
        return handler({ session: current, seat, peer }, params);
      };
      const result = method === "window.wait" ? await invoke(session) : await enqueue(async () => {
        if (method === "window.subscribe" || method === "window.unsubscribe" || method === "input.release") return invoke(session);
        return workspace.withSession(session.id, invoke);
      });
      send({ id, result });
      if (method === "window.subscribe") {
        live = true;
        for (const params of buffered) notification("window.event", params);
        buffered = [];
      }
    } catch (error) {
      if (error instanceof RpcError) respondError(id, error.code, error.message);
      else respondError(id, -32000, (error as Error).message);
    }
  }
  const frame = jsonLines(line => {
    if (++inflight > 128) { socket.destroy(new Error("Too many pending control requests")); return; }
    void receive(line).finally(() => inflight--).catch(error => socket.destroy(error as Error));
  });
  socket.setEncoding("utf8");
  socket.on("data", data => {
    try { frame(data); } catch (error) { socket.destroy(error as Error); }
  });
  socket.on("error", error => console.error(`Control peer: ${error.message}`));
  socket.on("close", () => {
    disconnect.abort(new Error("Control client disconnected"));
    peer.unsubscribe();
    void enqueue(() => seat.release(peer)).catch(error => console.error(`Release input: ${error.message}`));
  });
}

export async function serveControl(id: string) {
  const dir = workspace.sessionPath(id);
  const session = await workspace.readSession(dir, basename(dir));
  if (process.env.AWI_SESSION_TOKEN !== session.token) throw new Error("Control service can only start inside its workspace");
  process.umask(0o077);
  const seat = new InputSeat(session);
  const enqueue = serial();
  const server = createServer(socket => connection(socket, session, seat, enqueue));
  server.maxConnections = 64;
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
    seat.close();
    process.exit(0);
  });
  await new Promise<void>((_resolve, reject) => {
    server.once("error", reject);
    server.listen(controlPath(session));
  });
}
