import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { height, width, type Geometry, type Session } from "../session";
import { checkProcessCleanup, processes, signalOwned } from "./processes";
export { processes, signalOwned } from "./processes";

declare const ADM_INPUT_SEAT_BASE64: string;
const embeddedInputSeat = typeof ADM_INPUT_SEAT_BASE64 === "undefined" ? null : ADM_INPUT_SEAT_BASE64;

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
    ATSPI_DBUS_IMPLEMENTATION: "dbus-daemon",
  };
}

export async function run(args: string[], env: NodeJS.ProcessEnv, input?: string) {
  const child = Bun.spawn(args, {
    env, stdout: "pipe", stderr: "pipe", timeout: 10000,
    ...(input !== undefined && { stdin: new Blob([input]) }),
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(`${args[0]} (${code}): ${err || out}`);
  return out;
}

export function launch(args: string[], session: Session, log: string, env: NodeJS.ProcessEnv = session.env, cwd = session.env.HOME) {
  const fd = openSync(join(session.dir, log), "a", 0o600);
  try {
    const child = spawn(args[0]!, args.slice(1), {
      env, cwd, detached: true, stdio: ["ignore", fd, fd],
    });
    return new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(child.pid!); });
    });
  } finally { closeSync(fd); }
}

export async function stop(session: Session) {
  // Kill descendants even if an application daemonized out of its process group.
  const deadline = Date.now() + 10000;
  for (;;) {
    const pids = processes(session.token);
    if (!pids.length) return;
    if (Date.now() >= deadline) throw new Error("Session processes did not stop; retry destroy");
    for (const pid of pids) signalOwned(pid, session.token, 9);
    await Bun.sleep(10);
  }
}

export async function ipc(session: Session, command: string, type?: string) {
  if (!session.env.SWAYSOCK) throw new Error("Private Sway IPC unavailable");
  const text = await run([
    "swaymsg", "-s", session.env.SWAYSOCK!, "-r",
    ...(type ? ["-t", type] : []), command,
  ], session.env);
  const result = JSON.parse(text);
  if (Array.isArray(result) && result.some(item => item.success === false)) throw new Error(text);
  return result;
}

export function checkTools() {
  checkProcessCleanup();
  for (const tool of ["sway", "swaymsg", "grim", "wtype", "wayland-info", "dbus-run-session", "awi-input-seat"]) {
    if (tool === "awi-input-seat" && embeddedInputSeat) continue;
    if (!Bun.which(tool)) throw new Error(`Missing ${tool}; run inside nix develop path:.`);
  }
}

export function accessibilityAvailable(path = process.env.PATH) {
  return Boolean(Bun.which("adm-atspi", { PATH: path }) && Bun.which("adm-atspi-bus", { PATH: path }));
}

async function configureAccessibility(session: Session) {
  if (!accessibilityAvailable(session.env.PATH)) return "";
  const services = join(session.dir, "run", "services");
  await mkdir(services, { mode: 0o700 });
  const launcher = Bun.which("adm-atspi-bus", { PATH: session.env.PATH })!;
  await writeFile(join(services, "org.a11y.Bus.service"), `[D-BUS Service]\nName=org.a11y.Bus\nExec=${JSON.stringify(launcher)}\n`, { mode: 0o600 });
  session.accessibilityVersion = 1;
  return `<servicedir>${services}</servicedir>`;
}

async function waitForOutput(session: Session, deadline: number, signal: AbortSignal) {
  const { dir, size, token } = session;
  let lastError: unknown;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const entries = await readdir(session.env.XDG_RUNTIME_DIR!);
      const socket = entries.find(name => name.startsWith("sway-ipc.") && name.endsWith(".sock"));
      const display = entries.find(name => /^wayland-\d+$/.test(name));
      if (socket && display) {
        session.env.SWAYSOCK = join(dir, "run", socket);
        session.env.WAYLAND_DISPLAY = join(dir, "run", display);
        const output = await geometry(session);
        if (output.width === size!.width && output.height === size!.height) return;
      }
    } catch (error) { lastError = error; }
    if (!processes(token).length) break;
    await Bun.sleep(50);
  }
  const log = await readFile(join(dir, "compositor.log"), "utf8");
  throw new Error(`Sway not ready: ${lastError || "no output"}\n${log}`);
}

async function waitForSeat(session: Session, deadline: number, signal: AbortSignal) {
  const path = join(session.dir, "run", "input.sock");
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const seats = await ipc(session, "", "get_seats");
    if (seats.some((seat: { name: string; capabilities: number }) => seat.name === "seat0" && (seat.capabilities & 3) === 3)) {
      try { if ((await lstat(path)).isSocket()) return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    await Bun.sleep(25);
  }
  const log = await readFile(join(session.dir, "input-seat.log"), "utf8");
  throw new Error(`Virtual seat not ready: ${log}`);
}

export async function start(session: Session, signal: AbortSignal) {
  const { dir } = session;
  const { width, height } = session.size!;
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
  ${await configureAccessibility(session)}
  <policy context="default">
    <allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/>
  </policy>
</busconfig>`, { mode: 0o600 });
  signal.throwIfAborted();
  await launch([
    "dbus-run-session", `--config-file=${join(dir, "dbus.conf")}`,
    "--", "sway", "-c", join(dir, "sway.conf"),
  ], session, "compositor.log");
  const deadline = Date.now() + 15000;
  await waitForOutput(session, deadline, signal);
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
  await waitForSeat(session, deadline, signal);
  session.inputVersion = 1;
  await ipc(session, "seat seat0 cursor set 0 0");
}

export async function status(session: Session) {
  await ipc(session, "", "get_version");
}

export function ready(session: Session) {
  return Boolean(session.env.SWAYSOCK && session.env.WAYLAND_DISPLAY);
}

export async function geometry(session: Session): Promise<Geometry> {
  if (!ready(session)) throw new Error("Session creation incomplete");
  const outputs = await ipc(session, "", "get_outputs");
  const output = outputs.find((item: { name: string }) => item.name === "HEADLESS-1");
  if (!output?.active || output.scale !== 1) throw new Error("Session output unavailable");
  return { width: output.rect.width, height: output.rect.height };
}

export async function resize(session: Session, size: Geometry) {
  await ipc(session, `output HEADLESS-1 mode ${size.width}x${size.height}`);
  const actual = await geometry(session);
  if (actual.width !== size.width || actual.height !== size.height) throw new Error("Output did not resize");
}

export async function exec(session: Session, args: string[], cwd?: string) {
  if (!args[0]) throw new Error("exec requires a command and optional arguments");
  await status(session);
  return launch(args, session, "apps.log", session.env, cwd);
}

export async function screenshot(session: Session, path: string) {
  await run(["grim", "-o", "HEADLESS-1", path], session.env);
}

export function coordinates(x: string, y: string, size = { width, height }) {
  const { width, height } = size;
  const values: [number, number] = [Number(x), Number(y)];
  const [pixelX, pixelY] = values;
  if (!x.trim() || !y.trim() || !values.every(Number.isInteger) ||
      pixelX < 0 || pixelX >= width || pixelY < 0 || pixelY >= height) {
    throw new Error(`Coordinates must be integer pixels within ${width}x${height}`);
  }
  return values;
}

export async function click(session: Session, x: string, y: string, button = "left") {
  coordinates(x, y, session.size);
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
