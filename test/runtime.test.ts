import { expect, test } from "bun:test";
import { dimensions, canonicalId, namedId, publicSession } from "../src/session";
import { windowsIn } from "../src/backends/linux-desktop";
import { swayFrame, swayFrames } from "../src/backends/sway-events";
import { jsonLines, maxLine } from "../src/control-client";
import { signalOwned } from "../src/backends/processes";
import { environment, guestCwd, runArguments } from "../src/backends/macos";
import { openPane } from "../examples/pane-client";

test("named sessions canonicalize without allowing path traversal or colliding with generated IDs", () => {
  expect(namedId("project-5")).toBe("n-project-5");
  expect(canonicalId("project-5")).toBe("n-project-5");
  expect(canonicalId("n-project-5")).toBe("n-project-5");
  expect(canonicalId("s-aB3456")).toBe("s-aB3456");
  for (const name of ["../x", "n-project-5", "s-aB3456", "UPPER", "", "a".repeat(31)]) {
    expect(() => namedId(name)).toThrow();
  }
  expect(publicSession({ id: "n-project-5", name: "project-5", dir: "/private", token: "secret", env: { PATH: "secret" },
    size: dimensions({ width: "800", height: 500 }) })).toEqual({
    id: "n-project-5", name: "project-5", directory: "/private", width: 800, height: 500,
  });
  for (const width of [0, -1, "4e2", "800; exit", "8193", "", 1.5]) expect(() => dimensions({ width })).toThrow();
});

test("walks Sway view containers, including hidden floating scratchpad windows", () => {
  const rect = { x: 0, y: 0, width: 640, height: 480 };
  const base = { rect, focused: false, name: null };
  const tree = { ...base, id: 1, type: "root", nodes: [
    { ...base, id: 2, type: "workspace", name: "__i3_scratch", floating_nodes: [
      { ...base, id: 3, type: "floating_con", app_id: "foot", visible: false },
    ] },
    { ...base, id: 4, type: "con", shell: "xdg_shell", focused: true },
    { ...base, id: 5, type: "con" },
  ] };
  expect(windowsIn(tree).map(({ id, floating, minimized, visible }) => ({ id, floating, minimized, visible }))).toEqual([
    { id: 3, floating: true, minimized: true, visible: false },
    { id: 4, floating: false, minimized: false, visible: true },
  ]);
});

test("parses split and coalesced Sway and JSON-RPC frames with limits", () => {
  const events: unknown[] = [];
  const read = swayFrames((kind, body) => events.push([kind, body]));
  const first = swayFrame(2, '{"success":true}');
  read(first.subarray(0, 3));
  expect(events).toEqual([]);
  read(Buffer.concat([first.subarray(3), swayFrame(0x80000003, '{"change":"new"}')]));
  expect(events).toEqual([[2, { success: true }], [0x80000003, { change: "new" }]]);
  expect(() => read(Buffer.alloc(14))).toThrow("Invalid Sway IPC frame");
  const lines: string[] = [];
  const frame = jsonLines(line => lines.push(line));
  frame('{"id":');
  frame('3}\n{}\n');
  expect(lines).toEqual(['{"id":3}', '{}']);
  expect(() => frame("x".repeat(maxLine + 1))).toThrow("too large");
});

test("a pane only tears down the session it created, including failed stream startup", async () => {
  const calls: string[][] = [];
  const failing = async (...args: string[]) => {
    calls.push(args);
    if (args[0] === "create") return { id: "n-owned" };
    if (args[0] === "stream") throw new Error("cannot stream");
    if (args[0] === "destroy") return { ok: true };
    throw new Error("unexpected action");
  };
  await expect(openPane(failing, ["--name", "owned"])).rejects.toThrow("cannot stream");
  expect(calls).toEqual([["create", "--name", "owned"], ["stream", "n-owned"], ["destroy", "n-owned"]]);
});

test("Tart arguments and state never import a caller's VM registry or launch a host window", () => {
  expect(runArguments("/project with spaces", true)).toEqual([
    "tart", "run", "--no-graphics", "--no-clipboard", "--no-audio", "--no-usb-accessories", "--suspendable",
    "--dir", "project:/project with spaces", "desktop",
  ]);
  for (const project of ["/", "relative", "/remote:share"]) expect(() => runArguments(project)).toThrow();
  const env = environment("/private/session", "token");
  expect(env.TART_HOME).toBe("/private/session/tart");
  expect((env as Record<string, string>).DISPLAY).toBeUndefined();
  expect(guestCwd("/repo", "/repo/src")).toBe("/Volumes/My Shared Files/project/src");
  expect(guestCwd("/repo", "/repo-other/src")).toBe("/repo-other/src");
});

test.skipIf(process.platform !== "linux")("pidfd cleanup never signals a PID with a different session token", async () => {
  const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
    stdin: "pipe", env: { AWI_SESSION_TOKEN: "unrelated-test-token" },
  });
  try { signalOwned(child.pid, "target-session-token", 9); }
  finally { child.stdin.end(); }
  expect(await child.exited).toBe(0);
});