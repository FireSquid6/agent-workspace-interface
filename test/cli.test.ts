import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { program } from "../src/cli";
import * as workspace from "../src/workspace";
import * as control from "../src/control-client";
import { version } from "../package.json";

for (const command of [program, ...program.commands]) {
  command.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
}
afterEach(() => mock.restore());

const session: workspace.Session = { id: "s-Ab1234", dir: "/private", token: "private-token", env: {} };
const parse = (args: string[]) => program.parseAsync(args, { from: "user" });

test("Commander supplies root/subcommand help and version", async () => {
  expect(program.helpInformation()).toContain("Agent Desktop Manager");
  expect(program.helpInformation()).toContain("exec [options] <session> <command> [args...]");
  expect(program.version()).toBe(version);
  await expect(parse(["--help"])).rejects.toMatchObject({ code: "commander.helpDisplayed", exitCode: 0 });
  await expect(parse(["exec", "--help"])).rejects.toMatchObject({ exitCode: 0 });
  await expect(parse(["--version"])).rejects.toMatchObject({ code: "commander.version", exitCode: 0 });
});

test("invalid commands and arity fail before touching session state", async () => {
  const lock = spyOn(workspace, "withSession");
  for (const args of [
    ["unknown"], ["list", "extra"], ["create", "extra"], ["view"],
    ["type", session.id], ["exec", session.id], ["destroy", session.id, "extra"],
  ]) {
    await expect(parse(args)).rejects.toMatchObject({ exitCode: 1 });
  }
  expect(lock).not.toHaveBeenCalled();
});

test("exec preserves application flags and separators without interpreting them", async () => {
  const output = spyOn(console, "log").mockImplementation(() => {});
  const lock = spyOn(workspace, "withSession").mockImplementation(async (_id, action) => action(session));
  const exec = spyOn(workspace, "exec").mockResolvedValue(123);
  const args = ["foot", "--config=/dev/null", "-e", "sh", "-c", "echo hello", "--", "--help"];
  await parse(["exec", session.id, ...args]);
  expect(lock).toHaveBeenCalledWith(session.id, expect.any(Function));
  expect(exec).toHaveBeenCalledWith(session, args, undefined);
  expect(output).toHaveBeenCalledWith('{"pid":123}');
  await parse(["exec", "--cwd", "some-project", session.id, ...args, "--cwd", "not-an-adm-option"]);
  expect(exec).toHaveBeenLastCalledWith(session, [...args, "--cwd", "not-an-adm-option"], resolve("some-project"));
});

test("type treats option-looking values as literal text and preserves JSON output", async () => {
  const output = spyOn(console, "log").mockImplementation(() => {});
  spyOn(workspace, "withSession").mockImplementation(async (_id, action) => action(session));
  const endpoint = { protocol: "jsonrpc-2.0", framing: "ndjson", transport: "unix", socket: "/private/control" } as const;
  spyOn(control, "ensureControl").mockResolvedValue(endpoint);
  const call = spyOn(control, "callControl").mockResolvedValue({ ok: true });
  for (const text of ["--help", "-k Return; $(touch /tmp/no)", "hello world"]) {
    await parse(["type", session.id, text]);
    expect(call).toHaveBeenLastCalledWith(endpoint, "input.type", { text });
  }
  expect(output).toHaveBeenCalledTimes(3);
  expect(output).toHaveBeenLastCalledWith('{"ok":true}');
});

test("create returns public session information without private metadata", async () => {
  spyOn(workspace, "create").mockResolvedValue(session);
  const output = spyOn(console, "log").mockImplementation(() => {});
  await parse(["create"]);
  expect(output).toHaveBeenCalledWith(JSON.stringify({
    id: session.id, directory: session.dir, width: workspace.width, height: workspace.height,
  }));
});

test("screenshot, click, key, and destroy keep their arguments and JSON responses", async () => {
  spyOn(workspace, "withSession").mockImplementation(async (_id, action) => action(session));
  const output = spyOn(console, "log").mockImplementation(() => {});
  const screenshot = spyOn(workspace, "screenshot").mockResolvedValue(undefined);
  const endpoint = { protocol: "jsonrpc-2.0", framing: "ndjson", transport: "unix", socket: "/private/control" } as const;
  spyOn(control, "ensureControl").mockResolvedValue(endpoint);
  const call = spyOn(control, "callControl").mockResolvedValue({ ok: true });
  const cleanup = spyOn(workspace, "cleanup").mockResolvedValue(undefined);
  await parse(["screenshot", session.id, "image.png"]);
  expect(screenshot).toHaveBeenCalledWith(session, resolve("image.png"));
  expect(output).toHaveBeenLastCalledWith(JSON.stringify({ path: resolve("image.png") }));
  await parse(["click", session.id, "10", "20", "right"]);
  expect(call).toHaveBeenLastCalledWith(endpoint, "input.click", { x: 10, y: 20, button: "right", cliToken: session.token });
  await parse(["click", session.id, "0", "0"]);
  expect(call).toHaveBeenLastCalledWith(endpoint, "input.click", { x: 0, y: 0, button: undefined, cliToken: session.token });
  await parse(["key", session.id, "ctrl+Return"]);
  expect(call).toHaveBeenLastCalledWith(endpoint, "input.key", { chord: "ctrl+Return", cliToken: session.token });
  await parse(["destroy", session.id]);
  expect(cleanup).toHaveBeenCalledWith(session);
  expect(output).toHaveBeenLastCalledWith('{"ok":true}');
});

test("list preserves its JSON response", async () => {
  const sessions = [{ id: session.id, directory: "/private", width: 1280, height: 720, status: "running" }];
  spyOn(workspace, "list").mockResolvedValue(sessions);
  const output = spyOn(console, "log").mockImplementation(() => {});
  await parse(["list"]);
  expect(output).toHaveBeenCalledWith(JSON.stringify(sessions));
});
