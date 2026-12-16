import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { admClient, openPane } from "../examples/pane-client";
import type { Window } from "../src/backends/linux-desktop";
import { ControlClient } from "../src/control-client";
import { waitFile } from "./support";

const root = await mkdtemp("/tmp/adm-rpc-");
process.env.ADM_RUNTIME_DIR = root;
delete process.env.DISPLAY;
delete process.env.WAYLAND_DISPLAY;
const adm = admClient(process.env.ADM_EXECUTABLE ? [resolve(process.env.ADM_EXECUTABLE)] : [process.execPath, "src/cli.ts"]);
const pane = await openPane(adm);
const { id, directory } = pane.session;
let first: ControlClient | undefined;
let second: ControlClient | undefined;
const watchdog = setTimeout(() => { first?.close(); second?.close(); }, 30000);
try {
  const endpoint = await adm("control", id);
  assert.equal(endpoint.protocol, "jsonrpc-2.0");
  assert.equal((await stat(endpoint.socket)).mode & 0o777, 0o700);
  assert.deepEqual(await adm("control", id), endpoint);
  const event = Promise.withResolvers<{ change: string; window: Window }>();
  first = new ControlClient(endpoint.socket, (method, params) => {
    if (method === "window.event" && params.window.title === "control-probe") event.resolve(params);
  });
  second = new ControlClient(endpoint.socket);
  await first.call("window.subscribe");
  const windowWait = first.call<Window>("window.wait", { title: "control-probe" });
  await second.call("session.exec", {
    cwd: resolve("test"), argv: ["foot", "--config=/dev/null", "--title=control-probe", process.execPath, "input-app.ts", directory],
  });
  const window = await windowWait;
  assert.equal(window.id, (await event.promise).window.id);
  await waitFile(join(directory, "ready"));
  await assert.rejects(first.call("input.move", { x: "1; exit", y: 0 }), { code: -32602 });
  await assert.rejects(first.call("input.move", { x: 0, y: 0, other: 1 }), { code: -32602 });
  await assert.rejects(first.call("input.keyState", { key: "a", state: "down", cliToken: "invalid" }), { code: -32602 });
  await assert.rejects(first.call("unknown"), { code: -32601 });
  await first.call("input.move", { x: 100, y: 100 });
  await first.call("input.keyState", { key: "Shift_L", state: "down" });
  await first.call("input.key", { chord: "a" });
  await first.call("input.keyState", { key: "Shift_L", state: "up" });
  await first.call("input.button", { button: "left", state: "down" });
  await first.call("input.keyState", { key: "Shift_L", state: "down" });
  await assert.rejects(second.call("input.move", { x: 101, y: 101 }), /Another control client/);
  const pressed = /\x1b\[<0;\d+;\d+M/;
  const released = /\x1b\[<0;\d+;\d+m/;
  await waitFile(join(directory, "input"), value => value.startsWith("A") && pressed.test(value));
  first.close();
  await waitFile(join(directory, "input"), value => released.test(value));
  await second.call("input.keyState", { key: "b", state: "down" });
  await second.call("input.keyState", { key: "b", state: "up" });
  await waitFile(join(directory, "input"), value => value.includes("b"));
  await adm("key-down", id, "Shift_L");
  await adm("key", id, "c");
  await adm("key-up", id, "Shift_L");
  await waitFile(join(directory, "input"), value => value.includes("C"));
  await adm("double-click", id, "100", "100");
  await adm("drag", id, "100", "100", "140", "140");
  await adm("scroll", id, "0", "-1");
  await waitFile(join(directory, "input"), value => value.includes("\x1b[<64;"));
  const action = async (action: string, values?: number[]) => second!.call("window.action", { id: window.id, action, values });
  const inspect = async () => (await second!.call<Window[]>("window.list")).find(item => item.id === window.id)!;
  const observe = async (matches: (window: Window) => boolean) => {
    // The compositor can acknowledge a command before the application commits its new bounds.
    for (;;) if (matches(await inspect())) return;
  };
  await action("minimize");
  assert.equal((await inspect()).minimized, true);
  await action("focus");
  assert.equal((await inspect()).focused, true);
  await action("fullscreen");
  assert.equal((await inspect()).fullscreen, true);
  await action("fullscreen", [0]);
  assert.equal((await inspect()).fullscreen, false);
  await action("resize", [450, 300]);
  await action("move", [100, 100]);
  // A terminal can snap its committed bounds to its character grid.
  await observe(({ bounds: { x, y, width, height } }) => x === 100 && y === 100 &&
    Math.abs(width - 450) <= 32 && Math.abs(height - 300) <= 32);
  await action("maximize");
  await observe(({ bounds: { x, y, width, height } }) => x === 0 && y === 0 && width >= 1248 && height >= 688);
  const processes = await second.call<{ name: string }[]>("session.processes");
  assert.ok(processes.some(proc => proc.name === "foot"));
  const log = await second.call<{ log: string }>("session.logs", { log: "apps" });
  assert.equal(log.log, "apps");
  await action("close");
  console.log("PASS: private RPC reconnect, validated input, window events/wait/actions, disconnect release and CLI latches");
} catch (error) {
  try { console.error(`Input observed: ${JSON.stringify(await readFile(join(directory, "input"), "utf8"))}`); }
  catch (readError) { console.error(readError); }
  throw error;
} finally {
  clearTimeout(watchdog);
  first?.close();
  second?.close();
  await pane.close();
  await rm(root, { recursive: true, force: true });
}
