import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, readdirSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

declare const ADM_INPUT_SEAT_BASE64: string;
const embeddedInputSeat = typeof ADM_INPUT_SEAT_BASE64 === "undefined" ? null : ADM_INPUT_SEAT_BASE64;

export const width = 1280;
export const height = 720;
const root = `/tmp/awi-${process.getuid!()}`;
export type Session = { id: string; dir: string; token: string; env: Record<string, string> };

export function sessionPath(id: string) {
  if (!/^s-[a-zA-Z0-9]{6}$/.test(id)) throw new Error("Invalid session ID");
  return join(root, id);
}

export function environment(dir: string, token: string): Record<string, string> {
  return {
    PATH: process.env.PATH!, LANG: process.env.LANG || "C.UTF-8",
    ...(process.env.XDG_DATA_DIRS ? { XDG_DATA_DIRS: process.env.XDG_DATA_DIRS } : {}),
    HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: join(dir, "run"),
    TMPDIR: join(dir, "tmp"), AWI_SESSION_TOKEN: token,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(dir, "run", "bus")}`,
    WLR_BACKENDS: "headless", WLR_HEADLESS_OUTPUTS: "1", WLR_RENDERER: "pixman",
    WLR_LIBINPUT_NO_DEVICES: "1", XDG_SESSION_TYPE: "wayland",
    GDK_BACKEND: "wayland", QT_QPA_PLATFORM: "wayland", MOZ_ENABLE_WAYLAND: "1",
  };
}

export async function run(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(args, { env, stdout: "pipe", stderr: "pipe", timeout: 10000 });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(`${args[0]} (${code}): ${err || out}`);
  return out;
}

export function launch(args: string[], session: Session, log: string, env: NodeJS.ProcessEnv = session.env) {
  const fd = openSync(join(session.dir, log), "a", 0o600);
  try {
    const child = spawn(args[0]!, args.slice(1), {
      env, cwd: session.env.HOME, detached: true, stdio: ["ignore", fd, fd],
    });
    return new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(child.pid!); });
    });
  } finally { closeSync(fd); }
}

// Match private inherited tokens, not process names or potentially stale PID files.
export function processes(token: string) {
  const marker = `AWI_SESSION_TOKEN=${token}`;
  return readdirSync("/proc").filter(name => /^\d+$/.test(name)).flatMap(name => {
    try {
      const env = readFileSync(`/proc/${name}/environ`, "utf8").split("\0");
      return env.includes(marker) ? [Number(name)] : [];
    } catch (error: any) {
      if (["ENOENT", "ESRCH", "EACCES"].includes(error.code)) return [];
      throw error;
    }
  });
}

export async function cleanup(session: Session) {
  // Kill descendants even if an application daemonized out of its process group.
  let pids = processes(session.token);
  while (pids.length) {
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error: any) { if (error.code !== "ESRCH") throw error; }
    }
    await Bun.sleep(10);
    pids = processes(session.token);
  }
  await rm(session.dir, { recursive: true, force: true });
}

export async function ipc(session: Session, command: string, type?: string) {
  const text = await run([
    "swaymsg", "-s", session.env.SWAYSOCK!, "-r",
    ...(type ? ["-t", type] : []), command,
  ], session.env);
  const result = JSON.parse(text);
  if (Array.isArray(result) && result.some(item => item.success === false)) throw new Error(text);
  return result;
}

export async function create(): Promise<Session> {
  for (const tool of ["sway", "swaymsg", "grim", "wtype", "wayland-info", "dbus-run-session", "awi-input-seat"]) {
    if (tool === "awi-input-seat" && embeddedInputSeat) continue;
    if (!Bun.which(tool)) throw new Error(`Missing ${tool}; run inside nix develop path:.`);
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077)) {
    throw new Error("Unsafe workspace root");
  }
  const dir = await mkdtemp(join(root, "s-"));
  const token = crypto.randomUUID();
  const session: Session = { id: dir.split("/").pop()!, dir, token, env: environment(dir, token) };
  const controller = new AbortController();
  const interrupted = () => controller.abort(new Error("Session creation interrupted"));
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    for (const folder of ["home", "config", "cache", "data", "state", "run", "tmp"]) {
      await mkdir(join(dir, folder), { mode: 0o700 });
    }
    await writeFile(join(dir, "sway.conf"), `xwayland disable
output HEADLESS-1 mode ${width}x${height} scale 1 pos 0 0
output * bg #202020 solid_color
seat seat0 fallback true
focus_follows_mouse no
default_border none
`, { mode: 0o600 });
    await writeFile(join(dir, "dbus.conf"), `<busconfig>
  <type>session</type>
  <listen>${session.env.DBUS_SESSION_BUS_ADDRESS}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/>
  </policy>
</busconfig>`, { mode: 0o600 });
    await writeFile(join(dir, "session.json"), JSON.stringify(session), { mode: 0o600 });
    controller.signal.throwIfAborted();
    await launch([
      "dbus-run-session", `--config-file=${join(dir, "dbus.conf")}`,
      "--", "sway", "-c", join(dir, "sway.conf"),
    ], session, "compositor.log");
    const deadline = Date.now() + 15000;
    let ready = false;
    let lastError: unknown;
    while (Date.now() < deadline) {
      controller.signal.throwIfAborted();
      try {
        const entries = await readdir(session.env.XDG_RUNTIME_DIR!);
        const socket = entries.find(name => name.startsWith("sway-ipc.") && name.endsWith(".sock"));
        const display = entries.find(name => /^wayland-\d+$/.test(name));
        if (socket && display) {
          session.env.SWAYSOCK = join(dir, "run", socket);
          session.env.WAYLAND_DISPLAY = join(dir, "run", display);
          const outputs = await ipc(session, "", "get_outputs");
          const output = outputs.find((out: any) => out.name === "HEADLESS-1");
          if (output?.active && output.rect.width === width &&
              output.rect.height === height && output.scale === 1) {
            ready = true;
            break;
          }
        }
      } catch (error) { lastError = error; }
      if (!processes(token).length) break;
      await Bun.sleep(50);
    }
    if (!ready) throw new Error(`Sway not ready: ${lastError || "no output"}\n${await readFile(join(dir, "compositor.log"), "utf8")}`);
    const protocols = await run(["wayland-info"], session.env);
    for (const protocol of ["zwlr_screencopy_manager_v1", "zwp_virtual_keyboard_manager_v1", "zwlr_virtual_pointer_manager_v1"]) {
      if (!protocols.includes(protocol)) throw new Error(`Missing Wayland protocol: ${protocol}`);
    }
    let inputSeat = "awi-input-seat";
    if (embeddedInputSeat) {
      inputSeat = join(dir, "input-seat");
      await writeFile(inputSeat, Buffer.from(embeddedInputSeat, "base64"), { mode: 0o700 });
    }
    await launch([inputSeat], session, "input-seat.log");
    let seatReady = false;
    while (Date.now() < deadline) {
      controller.signal.throwIfAborted();
      const seats = await ipc(session, "", "get_seats");
      if (seats.some((seat: any) => seat.name === "seat0" && (seat.capabilities & 3) === 3)) {
        seatReady = true;
        break;
      }
      await Bun.sleep(25);
    }
    if (!seatReady) throw new Error(`Virtual seat not ready: ${await readFile(join(dir, "input-seat.log"), "utf8")}`);
    await ipc(session, "seat seat0 cursor set 0 0");
    controller.signal.throwIfAborted();
    await writeFile(join(dir, "session.json"), JSON.stringify(session), { mode: 0o600 });
    controller.signal.throwIfAborted();
    return session;
  } catch (error) {
    await cleanup(session);
    throw error;
  } finally {
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
  }
}

export async function withSession<T>(id: string, action: (session: Session) => Promise<T>): Promise<T> {
  const dir = sessionPath(id);
  const lock = join(dir, "lock");
  await mkdir(lock); // Fail rather than race another operation (especially destroy).
  try {
    return await action(await readSession(dir, id));
  } finally { await rm(lock, { recursive: true, force: true }); }
}

async function readSession(dir: string, id: string): Promise<Session> {
  const session = JSON.parse(await readFile(join(dir, "session.json"), "utf8")) as Session;
  if (session.dir !== dir || session.id !== id || typeof session.token !== "string" || !session.env) {
    throw new Error("Incomplete or mismatched session metadata");
  }
  return session;
}

export async function list(directory = root) {
  let entries: string[];
  try { entries = await readdir(directory); }
  catch (error: any) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return Promise.all(entries.filter(id => /^s-[a-zA-Z0-9]{6}$/.test(id)).sort().map(async id => {
    const dir = join(directory, id);
    const summary = { id, directory: dir, width, height };
    let session: Session;
    try {
      session = await readSession(dir, id);
      if (!session.env.SWAYSOCK || !session.env.WAYLAND_DISPLAY) throw new Error("Session creation incomplete");
    }
    catch (error) { return { ...summary, status: "incomplete", error: String(error) }; }
    try {
      await ipc(session, "", "get_version");
      return { ...summary, status: "running" };
    } catch (error) { return { ...summary, status: "stopped", error: String(error) }; }
  }));
}

export async function exec(session: Session, args: string[]) {
  if (!args.length) throw new Error("exec requires a command and optional arguments");
  await ipc(session, "", "get_version");
  return launch(args, session, "apps.log");
}

export async function screenshot(session: Session, path: string) {
  await run(["grim", "-o", "HEADLESS-1", path], session.env);
}

export function coordinates(x: string, y: string) {
  const values: [number, number] = [Number(x), Number(y)];
  const [pixelX, pixelY] = values;
  if (!x.trim() || !y.trim() || !values.every(Number.isInteger) ||
      pixelX < 0 || pixelX >= width || pixelY < 0 || pixelY >= height) {
    throw new Error(`Coordinates must be integer pixels within ${width}x${height}`);
  }
  return values;
}

export async function click(session: Session, x: string, y: string, button = "left") {
  coordinates(x, y);
  if (!["left", "middle", "right"].includes(button)) throw new Error("Button must be left, middle or right");
  await ipc(session, `seat seat0 cursor set ${Number(x)} ${Number(y)}`);
  await ipc(session, `seat seat0 cursor press button${{ left: 1, middle: 2, right: 3 }[button]}`);
  await ipc(session, `seat seat0 cursor release button${{ left: 1, middle: 2, right: 3 }[button]}`);
}

export async function type(session: Session, text: string) {
  await run(["wtype", "--", text], session.env);
}

export async function key(session: Session, chord: string) {
  const parts = chord.split("+");
  const key = parts.pop()!;
  if (!/^[A-Za-z0-9_]+$/.test(key) ||
      parts.some(part => !["ctrl", "alt", "shift", "logo"].includes(part))) {
    throw new Error("Use [ctrl+alt+shift+logo+]XKB_keysym");
  }
  await run([
    "wtype", ...parts.flatMap(part => ["-M", part]), "-k", key,
    ...parts.reverse().flatMap(part => ["-m", part]),
  ], session.env);
}
