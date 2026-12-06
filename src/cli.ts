import { Command } from "commander";
import { resolve } from "node:path";
import * as workspace from "./workspace";
import { view } from "./view";
import { version } from "../package.json";

function print(result: unknown) {
  console.log(JSON.stringify(result));
}

export const program = new Command()
  .name("adm")
  .description("Agent Desktop Manager: isolated headless Wayland workspaces")
  .version(version)
  .enablePositionalOptions();

program.command("create")
  .description("Create a workspace")
  .action(async () => {
    const session = await workspace.create();
    print({ id: session.id, directory: session.dir, width: workspace.width, height: workspace.height });
  });

program.command("list")
  .description("List running, stopped, and incomplete workspaces")
  .action(async () => print(await workspace.list()));

program.command("view <session>")
  .description("Open a read-only workspace window on your desktop")
  .passThroughOptions()
  .action(async (id: string) => print(await workspace.withSession(id, view)));

program.command("exec <session> <command> [args...]")
  .description("Launch an application with its arguments unchanged")
  .passThroughOptions()
  .action(async (id: string, command: string, args: string[]) => {
    print(await workspace.withSession(id, async session => ({
      pid: await workspace.exec(session, [command, ...args]),
    })));
  });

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
    await workspace.withSession(id, session => workspace.click(session, x, y, button));
    print({ ok: true });
  });

program.command("type <session> <text>")
  .description("Type literal text into the focused window")
  .passThroughOptions()
  .action(async (id: string, text: string) => {
    await workspace.withSession(id, session => workspace.type(session, text));
    print({ ok: true });
  });

program.command("key <session> <chord>")
  .description("Send an XKB keysym with optional ctrl+alt+shift+logo modifiers")
  .passThroughOptions()
  .action(async (id: string, chord: string) => {
    await workspace.withSession(id, session => workspace.key(session, chord));
    print({ ok: true });
  });

program.command("destroy <session>")
  .description("Stop all session processes and delete its state")
  .passThroughOptions()
  .action(async (id: string) => {
    await workspace.withSession(id, workspace.cleanup);
    print({ ok: true });
  });

if (import.meta.main) {
  try {
    await program.parseAsync(process.argv.slice(2), { from: "user" });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
