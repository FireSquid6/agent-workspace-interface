import { afterEach, expect, mock, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { coordinates, environment, key, list, run, sessionPath, type, type Session } from "../src/workspace";

const originalSpawn = Bun.spawn;
afterEach(() => { Bun.spawn = originalSpawn; });

test("session IDs cannot escape the session root", () => {
  expect(sessionPath("s-ABC123")).toEndWith("/s-ABC123");
  for (const id of ["../human", "/tmp/x", "s-foo", "s-ABC123/..", ""]) {
    expect(() => sessionPath(id)).toThrow();
  }
});

test("coordinates are bounded absolute pixels, not IPC commands", () => {
  expect(coordinates("0", "0")).toEqual([0, 0]);
  expect(coordinates("1279", "719")).toEqual([1279, 719]);
  for (const pair of [["1280", "0"], ["0", "720"], ["-1", "0"], ["1.5", "0"], ["", "0"], ["1; exit", "0"]]) {
    expect(() => coordinates(pair[0]!, pair[1]!)).toThrow();
  }
});

test("environment isolates app state and never inherits display or bus targets", () => {
  const env = environment("/private/session", "token");
  expect(env.DISPLAY).toBeUndefined();
  expect(env.WAYLAND_DISPLAY).toBeUndefined();
  expect(env.SWAYSOCK).toBeUndefined();
  expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/private/session/run/bus");
  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "TMPDIR"]) {
    expect(env[name]).toStartWith("/private/session/");
  }
  expect(env.WLR_BACKENDS).toBe("headless");
});

test("text is passed literally and chord modifiers are released in reverse order", async () => {
  const calls: string[][] = [];
  Bun.spawn = mock((args: string[]) => {
    calls.push(args);
    return { stdout: new Blob([""]).stream(), stderr: new Blob([""]).stream(), exited: Promise.resolve(0) };
  }) as unknown as typeof Bun.spawn;
  const session = { env: {} } as Session;
  await type(session, "-k Return; $(touch /tmp/no)");
  await key(session, "ctrl+shift+Return");
  expect(calls).toEqual([
    ["wtype", "--", "-k Return; $(touch /tmp/no)"],
    ["wtype", "-M", "ctrl", "-M", "shift", "-k", "Return", "-m", "shift", "-m", "ctrl"],
  ]);
  await expect(key(session, "ctrl+Return;exit")).rejects.toThrow();
  await expect(key(session, "super+Return")).rejects.toThrow();
  expect(calls).toHaveLength(2);
});

test("list distinguishes running, stopped and incomplete sessions and ignores other entries", async () => {
  const directory = await mkdtemp("/tmp/adm-list-test-");
  try {
    for (const id of ["s-live00", "s-dead00", "s-half00", "s-host00", "not-a-session"]) {
      const dir = join(directory, id);
      await mkdir(dir);
      if (id === "s-half00" || id === "not-a-session") continue;
      await writeFile(join(dir, "session.json"), JSON.stringify({
        id, dir, token: "test", env: {
          SWAYSOCK: id === "s-host00" ? "/tmp/unrelated-session.sock" : join(dir, "run", id),
          WAYLAND_DISPLAY: join(dir, "run", "wayland-0"),
        },
      }));
    }
    Bun.spawn = mock((args: string[]) => ({
      stdout: new Blob(["{}"]).stream(),
      stderr: new Blob(["not running"]).stream(),
      exited: Promise.resolve(args.some(arg => arg.endsWith("/s-live00")) ? 0 : 1),
    })) as unknown as typeof Bun.spawn;
    const sessions = await list(directory);
    expect(sessions.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "s-dead00", status: "stopped" },
      { id: "s-half00", status: "incomplete" },
      { id: "s-host00", status: "incomplete" },
      { id: "s-live00", status: "running" },
    ]);
    expect(await list(join(directory, "missing"))).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("tool failures retain the exit code and stderr", async () => {
  Bun.spawn = mock(() => ({
    stdout: new Blob([""]).stream(),
    stderr: new Blob(["private socket unavailable"]).stream(),
    exited: Promise.resolve(2),
  })) as unknown as typeof Bun.spawn;
  await expect(run(["wtype", "text"], {})).rejects.toThrow(
    "wtype (2): private socket unavailable",
  );
});
