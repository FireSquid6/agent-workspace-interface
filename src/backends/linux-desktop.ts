import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Session } from "../session";
import { geometry, ipc, processes, run } from "./linux";
import { windowEvents } from "./sway-events";

export async function processList(session: Session) {
  if (session.backend === "tart") throw new Error("Process enumeration is unavailable for Tart guests");
  const entries = await Promise.all(processes(session.token).map(async pid => {
    try {
      const name = (await readFile(`/proc/${pid}/comm`, "utf8")).trimEnd();
      return { pid, name };
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
  }));
  return entries.filter(item => item !== null).sort((first, second) => first.pid - second.pid);
}

const logs = ["apps", "compositor", "input-seat", "wayvnc", "viewer", "control", "accessibility"];
export async function logTail(session: Session, log = "apps", bytes = 65536) {
  if (!logs.includes(log)) throw new Error(`Log must be one of: ${logs.join(", ")}`);
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024 * 1024) throw new Error("Invalid log byte count");
  const path = join(session.dir, `${log}.log`);
  let file;
  try { file = await open(path, "r"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { log, text: "", truncated: false };
    throw error;
  }
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, bytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, Math.max(0, size - bytes));
    return { log, text: buffer.toString("utf8", 0, bytesRead), truncated: size > bytes };
  } finally { await file.close(); }
}

export async function clipboard(session: Session, action: "read" | "write" | "clear", text = "") {
  if (!session.env.WAYLAND_DISPLAY) throw new Error("Private Wayland clipboard unavailable");
  if (action === "read") {
    try { return { text: await run(["wl-paste", "--type", "text", "--no-newline"], session.env) }; }
    catch (error) {
      if (/No selection|Nothing is copied/i.test((error as Error).message)) return { text: null };
      throw error;
    }
  }
  if (action === "clear") await run(["wl-copy", "--clear"], session.env);
  else {
    // The selection owner forks and holds its inherited fds until the clipboard changes.
    const child = Bun.spawn(["wl-copy", "--type", "text/plain;charset=utf-8"], {
      env: session.env, stdin: new Blob([text]), stdout: "ignore", stderr: "ignore", timeout: 10000,
    });
    const code = await child.exited;
    if (code !== 0) throw new Error(`wl-copy failed (${code})`);
  }
  return { ok: true };
}

export type AccessibilityAction = "snapshot" | "inspect" | "click" | "fill";
export async function accessibility(session: Session, action: AccessibilityAction, ref?: string, text?: string) {
  if (!session.accessibilityVersion) throw new Error("AT-SPI unavailable in this session; use windows and screenshots");
  if (action !== "snapshot" && !/^[a-zA-Z0-9_-]{1,4096}$/.test(ref ?? "")) throw new Error("Invalid accessibility reference");
  if (text !== undefined && (text.length > 262144 || text.includes("\0"))) throw new Error("Invalid fill text");
  return JSON.parse(await run(["adm-atspi", action, ...(ref ? [ref] : [])], session.env, text));
}

export type Bounds = { x: number; y: number; width: number; height: number };
type Node = {
  id: number; type: string; name: string | null; app_id?: string; pid?: number; rect: Bounds;
  focused: boolean; visible?: boolean; fullscreen_mode?: number; scratchpad_state?: string;
  shell?: string; window?: number; nodes?: Node[]; floating_nodes?: Node[];
};

export function describeWindow(node: Node, minimized = false, floating = false) {
  return {
    id: node.id, title: node.name ?? "", appId: node.app_id ?? null, pid: node.pid ?? null,
    bounds: node.rect, focused: node.focused, visible: !minimized && node.visible !== false,
    minimized, floating, fullscreen: Boolean(node.fullscreen_mode),
  };
}
export type Window = ReturnType<typeof describeWindow>;

export function windowsIn(tree: Node) {
  const windows: Window[] = [];
  const visit = (node: Node, minimized: boolean, floating: boolean) => {
    const hidden = minimized || node.name === "__i3_scratch";
    if (["con", "floating_con"].includes(node.type) && (node.app_id || node.shell || node.window)) {
      windows.push(describeWindow(node, hidden, floating));
    }
    for (const child of node.nodes ?? []) visit(child, hidden, floating);
    for (const child of node.floating_nodes ?? []) visit(child, hidden, true);
  };
  visit(tree, false, false);
  return windows.sort((first, second) => first.id - second.id);
}

export async function windows(session: Session) {
  return windowsIn(await ipc(session, "", "get_tree"));
}

async function findWindow(session: Session, id: number) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid window ID");
  const window = (await windows(session)).find(item => item.id === id);
  if (!window) throw new Error(`No window ${id} in this session`);
  return window;
}

export const windowActions = ["focus", "maximize", "minimize", "restore", "fullscreen", "close", "move", "resize"] as const;
export type WindowAction = typeof windowActions[number];
export async function windowAction(session: Session, id: number, action: WindowAction, values: number[] = []) {
  if (action === "fullscreen" ? values.length > 1 || values.some(value => value !== 0 && value !== 1) :
    values.length !== (action === "move" || action === "resize" ? 2 : 0)) throw new Error("Invalid values for window action");
  const window = await findWindow(session, id);
  const target = `[con_id=${id}]`;
  const commands: string[] = [];
  if ((action === "focus" || action === "restore") && window.minimized) commands.push("scratchpad show");
  switch (action) {
    case "focus": commands.push("focus"); break;
    case "restore": if (window.fullscreen) commands.push("fullscreen disable"); break;
    case "minimize": if (!window.minimized) commands.push("move scratchpad"); break;
    case "fullscreen": commands.push(values[0] === 0 ? "fullscreen disable" : "fullscreen enable"); break;
    case "close": commands.push("kill"); break;
    case "maximize": case "move": case "resize": {
      if (window.minimized) throw new Error("Restore the window before changing its bounds");
      if (values.some(value => !Number.isInteger(value) || value < 0 || value > 8192)) throw new Error("Invalid window dimensions");
      const size = action === "maximize" ? await geometry(session) : null;
      const [first, second] = size ? [size.width, size.height] : values;
      if (first === undefined || second === undefined) throw new Error("Expected two pixel values");
      commands.push("fullscreen disable", "floating enable");
      if (action === "move") commands.push(`move position ${first} ${second}`);
      else {
        if (!first || !second) throw new Error("Window dimensions must be positive");
        commands.push(`resize set ${first} ${second}`);
        if (size) commands.push("move position 0 0");
      }
      break;
    }
    default: throw new Error("Invalid window action");
  }
  if (commands.length) await ipc(session, commands.map(command => `${target} ${command}`).join("; "));
  return { ok: true };
}

export async function windowScreenshot(session: Session, id: number, path: string) {
  const window = await findWindow(session, id);
  if (!window.visible) throw new Error("Window is not visible");
  const output = await geometry(session);
  const { x, y, width, height } = window.bounds;
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const croppedWidth = Math.min(output.width, x + width) - left;
  const croppedHeight = Math.min(output.height, y + height) - top;
  if (croppedWidth <= 0 || croppedHeight <= 0) throw new Error("Window is outside the capture output");
  await run(["grim", "-g", `${left},${top} ${croppedWidth}x${croppedHeight}`, path], session.env);
  return { path };
}

export type WindowMatch = { id?: number; pid?: number; title?: string; appId?: string };
export async function waitWindow(session: Session, match: WindowMatch, timeout = 10000, signal?: AbortSignal) {
  if (!Object.values(match).some(value => value !== undefined && value !== "")) throw new Error("Set a window selector");
  if ([match.id, match.pid].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 1))) {
    throw new Error("Window ID and PID selectors must be positive integers");
  }
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300000) throw new Error("Invalid window timeout in milliseconds");
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new Error("Timed out waiting for window")), timeout);
  let wake = Promise.withResolvers<void>();
  const subscription = windowEvents(session, () => wake.resolve(), error => controller.abort(error));
  try {
    await subscription.ready;
    for (;;) {
      combined.throwIfAborted();
      const pending = wake;
      const window = (await windows(session)).find(item => item.visible &&
        (match.id === undefined || item.id === match.id) && (match.pid === undefined || item.pid === match.pid) &&
        (match.appId === undefined || item.appId === match.appId) &&
        (match.title === undefined || item.title.includes(match.title)));
      if (window) return window;
      // Subscribe before the first tree query so changes between queries cannot be lost.
      await new Promise<void>((resolve, reject) => {
        if (combined.aborted) return reject(combined.reason);
        const abort = () => reject(combined.reason);
        combined.addEventListener("abort", abort, { once: true });
        void pending.promise.then(() => { combined.removeEventListener("abort", abort); resolve(); });
      });
      wake = Promise.withResolvers<void>();
    }
  } finally { clearTimeout(timer); subscription.close(); }
}
