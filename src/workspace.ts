import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import * as linux from "./backends/linux";
import * as macos from "./backends/macos";
import { accessibility as atspi, type AccessibilityAction } from "./backends/linux-desktop";
import { resetViewServer } from "./view";
import { canonicalId, dimensions, isId, namedId, publicSession, type CreateOptions, type Lifecycle, type Session } from "./session";

export { height, width, publicSession, type Session } from "./session";
export { coordinates, environment, ipc, key, launch, processes, run, type } from "./backends/linux";
export { clipboard, logTail, processList, waitWindow, windowAction, windowActions, windows, windowScreenshot } from "./backends/linux-desktop";

const platformBackend = process.platform === "linux" ? "sway" : macos.onMac() ? "tart" : undefined;
function runtimeRoot() {
  if (!platformBackend) return undefined;
  const root = process.env.ADM_RUNTIME_DIR ?? `/tmp/${platformBackend === "sway" ? "awi" : "adm-mac"}-${process.getuid!()}`;
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(root) || normalize(root) !== root || root.endsWith("/") || root.length > 65) {
    throw new Error("ADM_RUNTIME_DIR must be a normalized absolute path (up to 65 ASCII path characters)");
  }
  return root;
}

const root = runtimeRoot();
const removed = new WeakSet<Session>();

function backend(): Lifecycle {
  if (!root) throw new Error(`Isolated workspaces are unavailable on ${process.platform}; no host desktop fallback`);
  return platformBackend === "tart" ? macos : linux;
}

type Capabilities = { platform: string; backend: string | null; available: boolean; reason?: string;
  experimental?: boolean; requirements?: string[]; features: Record<string, boolean> };
export function capabilities(): Capabilities {
  const platform = process.platform;
  if (!root) return {
    platform, backend: null, available: false, features: {},
    reason: platform === "win32" ? "Win32 desktop probe only; no verified Windows workspace transport" : "No isolated backend for this host",
  };
  let reason: string | undefined;
  try { backend().checkTools(); } catch (error) { reason = (error as Error).message; }
  if (platformBackend === "tart") return {
    platform, backend: "tart", available: !reason, reason, experimental: true,
    requirements: ["Local prepared macOS Tart archive", "Tart Guest Agent and adm-macos-guest in a guest GUI session"],
    features: { exec: !reason, screenshot: false, accessibility: false, click: false, resize: false,
      input: false, stream: false, control: false, suspend: false },
  };
  return {
    platform, backend: "sway", available: !reason, ...(reason && { reason }),
    features: {
      resize: !reason, exec: !reason, screenshot: !reason, input: !reason, click: !reason, windows: !reason, control: !reason,
      heldInput: !reason,
      clipboard: !reason && Boolean(Bun.which("wl-copy") && Bun.which("wl-paste")),
      accessibility: !reason && linux.accessibilityAvailable(),
      stream: !reason && Boolean(Bun.which("wayvnc")),
      view: !reason && Boolean(Bun.which("wayvnc") && Bun.which("vncviewer")),
    },
  };
}

export function sessionPath(reference: string) {
  const id = canonicalId(reference);
  if (!root) throw new Error(`Isolated workspaces are unavailable on ${process.platform}`);
  return join(root, id);
}

async function privateDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
    throw new Error("Unsafe workspace directory");
  }
}

async function save(session: Session) {
  const temp = join(session.dir, "session.next");
  await writeFile(temp, JSON.stringify(session), { mode: 0o600 });
  await rename(temp, join(session.dir, "session.json"));
}

export async function create(options: CreateOptions = {}): Promise<Session> {
  const driver = backend();
  const size = dimensions(options);
  const id = options.name === undefined ? undefined : namedId(options.name);
  driver.checkTools();
  if (platformBackend !== "tart" && (options.image !== undefined || options.project !== undefined || options.suspendable)) {
    throw new Error("--image, --project and --suspendable are only for the macOS Tart backend");
  }
  await mkdir(root!, { recursive: true, mode: 0o700 });
  await privateDirectory(root!);
  if (platformBackend === "sway" && root!.length + (id?.length ?? 8) > 66) {
    throw new Error("Session name and runtime directory are too long for Unix sockets");
  }
  const dir = id ? join(root!, id) : await mkdtemp(join(root!, "s-"));
  if (id) await mkdir(dir, { mode: 0o700 });
  const token = crypto.randomUUID();
  const session: Session = {
    id: basename(dir), dir, token, size, name: options.name, backend: platformBackend, env: driver.environment(dir, token),
  };
  const lock = join(dir, "lock");
  const controller = new AbortController();
  const interrupted = () => controller.abort(new Error("Session creation interrupted"));
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    await mkdir(lock);
    await save(session);
    await driver.start(session, controller.signal, options);
    controller.signal.throwIfAborted();
    await save(session);
    return session;
  } catch (error) {
    await cleanup(session);
    throw error;
  } finally {
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
    if (!removed.has(session)) await rm(lock, { force: true, recursive: true });
  }
}

export async function cleanup(session: Session) {
  await backend().stop(session);
  await rm(session.dir, { recursive: true, force: true });
  removed.add(session);
}

export async function readSession(dir: string, id: string): Promise<Session> {
  const session = JSON.parse(await readFile(join(dir, "session.json"), "utf8")) as Session;
  if (session.dir !== dir || session.id !== id || typeof session.token !== "string" || !session.token ||
      !session.env || (session.backend ?? "sway") !== platformBackend) {
    throw new Error("Incomplete or mismatched session metadata");
  }
  if (platformBackend === "sway") {
    const runtime = join(dir, "run");
    const env = session.env;
    const privateSockets = [env.SWAYSOCK, env.WAYLAND_DISPLAY].every(path => !path || dirname(path) === runtime);
    if (!privateSockets || env.DISPLAY !== undefined || (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR !== runtime) ||
        (env.DBUS_SESSION_BUS_ADDRESS && env.DBUS_SESSION_BUS_ADDRESS !== `unix:path=${join(runtime, "bus")}`)) {
      throw new Error("Session contains a non-private display or bus target");
    }
  }
  return session;
}

export async function withSession<T>(reference: string, action: (session: Session) => Promise<T>): Promise<T> {
  const dir = sessionPath(reference);
  await privateDirectory(root!);
  await privateDirectory(dir);
  const lock = join(dir, "lock");
  await mkdir(lock); // Fail rather than race another operation (especially destroy).
  let session: Session | undefined;
  try {
    session = await readSession(dir, basename(dir));
    return await action(session);
  } finally {
    if (!session || !removed.has(session)) await rm(lock, { recursive: true, force: true });
  }
}

async function summary(session: Session) {
  const info = publicSession(session);
  const driver = backend();
  if (!driver.ready(session)) return { ...info, status: "incomplete", error: "Session creation incomplete" };
  try {
    if (session.backend === "tart") return { ...info, status: await macos.state(session) };
    await driver.status(session);
    return { ...info, status: "running" };
  } catch { return { ...info, status: "stopped", error: "Session backend unavailable" }; }
}

export async function info(session: Session) {
  const state = await summary(session);
  const features = capabilities().features;
  if (session.backend === "tart") {
    try {
      if (state.status === "running") Object.assign(features, await macos.features(session));
      return { ...state, backend: "tart", capabilities: { ...features, suspend: Boolean(session.vm?.suspendable) } };
    } catch { return { ...state, backend: "tart", capabilities: features, error: "Guest integration unavailable" }; }
  }
  const size = state.status === "running" ? await backend().geometry(session) : dimensions(session.size);
  return { ...state, ...size, backend: "sway", capabilities: {
    ...features, heldInput: Boolean(session.inputVersion && features.heldInput),
    accessibility: Boolean(session.accessibilityVersion && features.accessibility),
  } };
}

export async function resize(session: Session, options: CreateOptions) {
  const size = dimensions(options);
  if (session.backend !== "tart") await resetViewServer(session);
  await backend().resize(session, size);
  session.size = size;
  await save(session);
  return publicSession(session);
}

export function click(session: Session, x: string, y: string, button?: string) {
  return (session.backend === "tart" ? macos : linux).click(session, x, y, button);
}

export function exec(session: Session, argv: string[], cwd?: string) {
  return (session.backend === "tart" ? macos : linux).exec(session, argv, cwd);
}

export function screenshot(session: Session, path: string) {
  return (session.backend === "tart" ? macos : linux).screenshot(session, path);
}

export function accessibility(session: Session, action: AccessibilityAction, ref?: string, text?: string) {
  return (session.backend === "tart" ? macos.accessibility : atspi)(session, action, ref, text);
}

export async function power(session: Session, action: "suspend" | "resume") {
  if (session.backend !== "tart") throw new Error("Suspend/resume supported only by eligible macOS guests");
  await macos[action](session);
  await save(session);
  return info(session);
}

export async function list(directory = root) {
  if (!directory) return [];
  let entries: string[];
  try {
    if (directory === root) await privateDirectory(directory);
    entries = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return Promise.all(entries.filter(isId).sort().map(async id => {
    const dir = join(directory, id);
    try {
      if (directory === root) await privateDirectory(dir);
      return await summary(await readSession(dir, id));
    } catch {
      return { id, directory: dir, ...dimensions(), status: "incomplete", error: "Session metadata unavailable" };
    }
  }));
}
