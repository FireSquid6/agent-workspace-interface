import { Command } from "commander";
import { resolve } from "node:path";
import * as workspace from "./workspace";
import { stream, view } from "./view";
import { callControl, ensureControl } from "./control-client";
import { serveControl } from "./control-server";
import { version } from "../package.json";

function print(result: unknown) {
  console.log(JSON.stringify(result));
}

async function input(id: string, method: string, params = {}) {
  const { endpoint, token } = await workspace.withSession(id, async session => ({
    endpoint: await ensureControl(session), token: session.token,
  }));
  print(await callControl(endpoint, `input.${method}`, method === "type" ? params : { ...params, cliToken: token }));
}

function pixel(value: string) {
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Expected integer pixels or scroll steps");
  return Number(value);
}

export const program = new Command()
  .name("adm")
  .description("Agent Desktop Manager: isolated desktop workspaces")
  .version(version)
  .enablePositionalOptions();

program.command("create")
  .description("Create a workspace")
  .option("--name <name>")
  .option("--width <pixels>")
  .option("--height <pixels>")
  .option("--image <archive>", "Local prepared Tart archive (macOS)")
  .option("--project <directory>", "Explicit guest project share (macOS)")
  .option("--suspendable", "Request guest suspend support (macOS)")
  .action(async options => print(workspace.publicSession(await workspace.create(options))));

program.command("capabilities")
  .description("Report the host backend and available features")
  .action(() => print(workspace.capabilities()));

program.command("info <session>")
  .description("Report session status, geometry and capabilities")
  .action(async (id: string) => print(await workspace.withSession(id, workspace.info)));

program.command("resize <session> <width> <height>")
  .description("Resize the workspace output in pixels")
  .action(async (id: string, width: string, height: string) => {
    print(await workspace.withSession(id, session => workspace.resize(session, { width, height })));
  });

for (const action of ["suspend", "resume"] as const) {
  program.command(`${action} <session>`).description(`${action} a supported macOS guest`)
    .action(async (id: string) => print(await workspace.withSession(id, session => workspace.power(session, action))));
}

program.command("list")
  .description("List running, stopped, and incomplete workspaces")
  .action(async () => print(await workspace.list()));

program.command("view <session>")
  .description("Open a read-only workspace window on your desktop")
  .passThroughOptions()
  .action(async (id: string) => print(await workspace.withSession(id, view)));

program.command("stream <session>")
  .description("Expose a private read-only RFB stream without launching a viewer")
  .action(async (id: string) => print(await workspace.withSession(id, stream)));

program.command("control <session>")
  .description("Start or reuse the workspace's private JSON-RPC endpoint")
  .action(async (id: string) => print(await workspace.withSession(id, ensureControl)));

program.command("exec <session> <command> [args...]")
  .description("Launch an application with its arguments unchanged")
  .option("--cwd <directory>", "Working directory (before SESSION)")
  .passThroughOptions()
  .action(async (id: string, command: string, args: string[], options: { cwd?: string }) => {
    print(await workspace.withSession(id, async session => ({
      pid: await workspace.exec(session, [command, ...args], options.cwd === undefined ? undefined : resolve(options.cwd)),
    })));
  });

program.command("processes <session>")
  .description("List session-owned processes")
  .action(async (id: string) => print(await workspace.withSession(id, workspace.processList)));

program.command("logs <session> [log]")
  .description("Read the tail of a session log (defaults to apps)")
  .option("--bytes <count>", "Maximum bytes at the end of the log")
  .action(async (id: string, log: string | undefined, options: { bytes?: string }) => {
    print(await workspace.withSession(id, session => workspace.logTail(session, log,
      options.bytes === undefined ? undefined : Number(options.bytes))));
  });

program.command("windows <session>")
  .description("List windows with session-local IDs and bounds")
  .action(async (id: string) => print(await workspace.withSession(id, workspace.windows)));

program.command("wait-window <session>")
  .description("Wait for a visible window matching all specified selectors")
  .option("--id <id>").option("--pid <pid>").option("--title <substring>").option("--app-id <name>")
  .option("--timeout <milliseconds>")
  .action(async (id: string, options: { id?: string; pid?: string; title?: string; appId?: string; timeout?: string }) => {
    const session = await workspace.withSession(id, async session => session);
    print(await workspace.waitWindow(session, {
      id: options.id === undefined ? undefined : Number(options.id),
      pid: options.pid === undefined ? undefined : Number(options.pid),
      title: options.title, appId: options.appId,
    }, options.timeout === undefined ? undefined : Number(options.timeout)));
  });

const window = program.command("window").description("Operate on one explicit session window");
for (const action of workspace.windowActions) {
  const args = action === "move" ? " <x> <y>" : action === "resize" ? " <width> <height>" :
    action === "fullscreen" ? " [state]" : "";
  window.command(`${action} <session> <id>${args}`).action(async (sessionId: string, id: string, ...args) => {
    const values = args.slice(0, action === "move" || action === "resize" ? 2 : action === "fullscreen" ? 1 : 0);
    if (action === "fullscreen" && values[0] !== undefined && !["on", "off"].includes(values[0])) {
      throw new Error("Fullscreen state must be on or off");
    }
    print(await workspace.withSession(sessionId, session => workspace.windowAction(session, Number(id), action,
      action === "fullscreen" ? [values[0] === "off" ? 0 : 1] : values.map(Number))));
  });
}
window.command("screenshot <session> <id> <file>").action(async (sessionId: string, id: string, file: string) => {
  print(await workspace.withSession(sessionId, session => workspace.windowScreenshot(session, Number(id), resolve(file))));
});

const clipboard = program.command("clipboard").description("Use the workspace's private text clipboard");
for (const action of ["read", "write", "clear"] as const) {
  clipboard.command(`${action} <session>${action === "write" ? " <text>" : ""}`).passThroughOptions()
    .action(async (id: string, text: string) => {
      print(await workspace.withSession(id, session => workspace.clipboard(session, action, action === "write" ? text : undefined)));
    });
}

const accessibility = program.command("accessibility").description("Inspect and operate on accessible elements");
for (const action of ["snapshot", "inspect", "click", "fill"] as const) {
  const args = action === "snapshot" ? "" : action === "fill" ? " <ref> <text>" : " <ref>";
  accessibility.command(`${action} <session>${args}`).passThroughOptions()
    .action(async (id: string, ref?: string, text?: string) => {
      print(await workspace.withSession(id, session => workspace.accessibility(session, action,
        action === "snapshot" ? undefined : ref, action === "fill" ? text : undefined)));
    });
}

program.command("screenshot <session> <file>")
  .description("Save the workspace as a PNG")
  .passThroughOptions()
  .action(async (id: string, file: string) => {
    const path = resolve(file);
    await workspace.withSession(id, session => workspace.screenshot(session, path));
    print({ path });
  });

program.command("click <session> <x> <y> [button]")
  .description("Click an absolute pixel position (button: left, middle, or right)")
  .passThroughOptions()
  .action(async (id: string, x: string, y: string, button?: string) => {
    if (process.platform === "darwin") print(await workspace.withSession(id, session => workspace.click(session, x, y, button)));
    else await input(id, "click", { x: pixel(x), y: pixel(y), button });
  });

program.command("move <session> <x> <y>").passThroughOptions()
  .action((id: string, x: string, y: string) => input(id, "move", { x: pixel(x), y: pixel(y) }));

program.command("double-click <session> <x> <y> [button]").passThroughOptions()
  .action((id: string, x: string, y: string, button?: string) =>
    input(id, "click", { x: pixel(x), y: pixel(y), button, count: 2 }));

program.command("drag <session> <x> <y> <to-x> <to-y> [button]").passThroughOptions()
  .action((id: string, x: string, y: string, toX: string, toY: string, button?: string) =>
    input(id, "drag", { x: pixel(x), y: pixel(y), toX: pixel(toX), toY: pixel(toY), button }));

program.command("scroll <session> <dx> <dy>").passThroughOptions()
  .action((id: string, dx: string, dy: string) => input(id, "scroll", { dx: pixel(dx), dy: pixel(dy) }));

for (const state of ["up", "down"] as const) {
  program.command(`button-${state} <session> <button>`).action((id: string, button: string) =>
    input(id, "button", { button, state }));
  program.command(`key-${state} <session> <key>`).action((id: string, key: string) =>
    input(id, "keyState", { key, state }));
}

program.command("release-input <session>")
  .description("Release input held by standalone key-down/button-down commands")
  .action((id: string) => input(id, "release"));

program.command("type <session> <text>")
  .description("Type literal text into the focused window")
  .passThroughOptions()
  .action((id: string, text: string) => input(id, "type", { text }));

program.command("key <session> <chord>")
  .description("Send an XKB keysym with optional ctrl+alt+shift+logo modifiers")
  .passThroughOptions()
  .action((id: string, chord: string) => input(id, "key", { chord }));

program.command("destroy <session>")
  .description("Stop all session processes and delete its state")
  .passThroughOptions()
  .action(async (id: string) => {
    await workspace.withSession(id, workspace.cleanup);
    print({ ok: true });
  });

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--internal-control" && args.length === 2) await serveControl(args[1]!);
    else await program.parseAsync(args, { from: "user" });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
