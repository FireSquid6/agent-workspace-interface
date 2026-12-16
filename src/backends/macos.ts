import { closeSync, openSync } from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { dimensions, type CreateOptions, type Geometry, type Session } from "../session";
import { coordinates } from "./linux";
import type { AccessibilityAction } from "./linux-desktop";

const vm = "desktop";
const template = "prepared";
const shared = "/Volumes/My Shared Files/project";
const guestHelper = "/usr/local/bin/adm-macos-guest";
export const onMac = () => process.platform === "darwin" && process.arch === "arm64";

export function checkTools() {
  if (!onMac()) throw new Error("Tart workspaces require an Apple silicon Mac running macOS 14 or later");
  if (!Bun.which("tart")) throw new Error("Tart is not installed; isolated macOS workspaces are unavailable");
  if (Number(release().split(".")[0]) < 23) throw new Error("Tart Guest Agent requires macOS 14 or later");
}

export function environment(dir: string, token: string) {
  return {
    PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8",
    HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"), TART_HOME: join(dir, "tart"), AWI_SESSION_TOKEN: token,
  };
}

export function runArguments(project?: string, suspendable = false) {
  if (project !== undefined && (!isAbsolute(project) || project === "/" || /[:\r\n\0]/.test(project))) {
    throw new Error("Tart project share must be an explicit absolute directory without colons");
  }
  return ["tart", "run", "--no-graphics", "--no-clipboard", "--no-audio", "--no-usb-accessories",
    ...(suspendable ? ["--suspendable"] : []),
    ...(project ? ["--dir", `project:${project}`] : []), vm];
}

async function tart(session: Session, args: string[], options: { timeout?: number; signal?: AbortSignal } = {}) {
  checkTools();
  // Recompute TART_HOME so no lifecycle action can target the caller's VM registry.
  const env = environment(session.dir, session.token);
  const child = Bun.spawn(["tart", ...args], {
    env, cwd: env.HOME, stdout: "pipe", stderr: "pipe", timeout: options.timeout ?? 10000, signal: options.signal,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(`tart ${args[0]} (${code}): ${stderr || stdout}`);
  return stdout;
}

type VMState = { OS: string; Running: boolean; State: string };
async function machine(session: Session, name = vm): Promise<VMState> {
  const state = JSON.parse(await tart(session, ["get", "--format", "json", name])) as VMState;
  if (state.OS !== "darwin") throw new Error("Refusing to use a non-macOS guest");
  return state;
}

async function guest(session: Session, args: string[]) {
  return JSON.parse(await tart(session, ["exec", vm, guestHelper, ...args]));
}

type GuestInfo = Geometry & { screenshot: boolean; accessibility: boolean; click: boolean };
async function guestInfo(session: Session): Promise<GuestInfo> {
  const result = await guest(session, ["ping"]);
  if (!Number.isInteger(result.width) || !Number.isInteger(result.height) || result.width < 1 || result.height < 1) {
    throw new Error("No macOS guest display");
  }
  return result;
}

async function until<T>(check: () => Promise<T | undefined>, signal: AbortSignal, timeout: number, message: string) {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const result = await check();
      if (result !== undefined) return result;
    } catch (error) { last = error; }
    await Bun.sleep(250);
  }
  throw new Error(`${message}${last ? `: ${(last as Error).message}` : ""}`);
}

async function boot(session: Session, signal: AbortSignal) {
  const log = openSync(join(session.dir, "compositor.log"), "a", 0o600);
  const env = environment(session.dir, session.token);
  const controller = new AbortController();
  const child = (() => {
    try {
      return Bun.spawn(runArguments(session.vm?.project, session.vm?.suspendable), {
        env, cwd: env.HOME, stdin: "ignore", stdout: log, stderr: log, detached: true,
      });
    } finally { closeSync(log); }
  })();
  try {
    const { width, height } = await Promise.race([
      until(() => guestInfo(session), AbortSignal.any([signal, controller.signal]), 180000, "macOS guest agent not ready"),
      child.exited.then(code => { throw new Error(`Tart exited during boot (${code}); see compositor.log`); }),
    ]);
    session.size = { width, height };
    child.unref();
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  } finally { controller.abort(); }
}

export async function start(session: Session, signal: AbortSignal, options: CreateOptions) {
  const archive = options.image ?? process.env.ADM_MACOS_IMAGE;
  if (!archive) throw new Error("Provide an existing local Tart export with --image FILE (or ADM_MACOS_IMAGE)");
  const path = await realpath(resolve(archive));
  if (!(await lstat(path)).isFile()) throw new Error("Expected a local prepared Tart archive file");
  const project = options.project === undefined ? undefined : await realpath(resolve(options.project));
  if (project && !(await lstat(project)).isDirectory()) throw new Error("Expected a project directory");
  runArguments(project, options.suspendable);
  session.vm = { project, suspendable: Boolean(options.suspendable) };
  for (const dir of [session.env.HOME!, session.env.TMPDIR!, session.env.TART_HOME!]) await mkdir(dir, { mode: 0o700 });
  await tart(session, ["import", path, template], { timeout: 1800000, signal });
  await machine(session, template);
  await tart(session, ["clone", template, vm], { timeout: 300000, signal });
  await tart(session, ["delete", template], { signal });
  const size = dimensions(session.size);
  await tart(session, ["set", "--display", `${size.width}x${size.height}px`, vm], { signal });
  signal.throwIfAborted();
  await boot(session, signal);
}

export function ready(session: Session) { return Boolean(session.vm); }

export async function state(session: Session) {
  const data = await machine(session);
  if (data.State.toLowerCase() === "suspended") return "suspended" as const;
  return data.Running ? "running" as const : "stopped" as const;
}

export async function status(session: Session) {
  if (await state(session) !== "running") throw new Error("macOS guest is not running");
}

export async function geometry(session: Session): Promise<Geometry> {
  const { width, height } = await guestInfo(session);
  return { width, height };
}

export async function features(session: Session) {
  const guest = await guestInfo(session);
  return { exec: true, screenshot: Boolean(guest.screenshot), accessibility: Boolean(guest.accessibility), click: Boolean(guest.click) };
}

export async function stop(session: Session) {
  const config = join(session.dir, "tart", "vms", vm, "config.json");
  if (!await Bun.file(config).exists()) return;
  if (await state(session) === "running") await tart(session, ["stop", "--timeout", "5", vm], { timeout: 20000 });
  await until(async () => await state(session) !== "running" ? true : undefined,
    AbortSignal.timeout(20000), 20000, "macOS guest did not stop");
}

export async function suspend(session: Session) {
  if (!session.vm?.suspendable) throw new Error("Workspace was not created with --suspendable");
  await tart(session, ["suspend", vm]);
  await until(async () => await state(session) === "suspended" ? true : undefined,
    AbortSignal.timeout(90000), 90000, "macOS guest did not suspend");
}

export async function resume(session: Session) {
  if (await state(session) !== "suspended") throw new Error("Workspace is not suspended");
  await boot(session, AbortSignal.timeout(180000));
}

export async function resize(_session: Session, _size: Geometry) {
  throw new Error("macOS guest display size is configured at creation; live resize unavailable");
}

export function guestCwd(project: string | undefined, cwd: string | undefined) {
  if (!cwd) return project ? shared : "";
  if (!project || (cwd !== project && !cwd.startsWith(`${project}/`))) return cwd;
  return shared + cwd.slice(project.length);
}

async function resolveGuestCwd(project: string | undefined, cwd: string | undefined) {
  if (!project || !cwd) return guestCwd(project, cwd);
  const host = await realpath(cwd).catch(error => {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return cwd;
    throw error;
  });
  const mapped = guestCwd(project, host);
  return mapped === host ? cwd : mapped;
}

export async function exec(session: Session, argv: string[], cwd?: string) {
  if (!argv[0]) throw new Error("exec requires a command and optional arguments");
  const directory = await resolveGuestCwd(session.vm?.project, cwd);
  const output = await guest(session, ["exec", directory, ...argv]);
  if (!Number.isSafeInteger(output.pid) || output.pid < 1) throw new Error("Guest did not report an application PID");
  return output.pid as number;
}

export async function screenshot(session: Session, path: string) {
  const result = await guest(session, ["screenshot"]);
  if (typeof result.png !== "string") throw new Error("Guest did not return a PNG");
  const png = Buffer.from(result.png, "base64");
  if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Guest returned invalid PNG data");
  await writeFile(path, png);
}

export async function click(session: Session, x: string, y: string, button = "left") {
  const size = await geometry(session);
  const pixels = coordinates(x, y, size);
  if (!["left", "right", "middle"].includes(button)) throw new Error("Button must be left, middle or right");
  return guest(session, ["click", ...pixels.map(String), button]);
}

export async function accessibility(
  session: Session, action: AccessibilityAction, ref?: string, text?: string,
) {
  if (action !== "snapshot" && !/^[a-zA-Z0-9_-]{1,4096}$/.test(ref ?? "")) {
    throw new Error("Invalid accessibility reference");
  }
  if (text !== undefined && (Buffer.byteLength(text) > 65536 || text.includes("\0"))) {
    throw new Error("Invalid guest fill text");
  }
  const args = ["accessibility", action];
  if (ref) args.push(ref);
  if (text !== undefined) args.push(text);
  return guest(session, args);
}
