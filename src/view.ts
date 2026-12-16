import { connect } from "node:net";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { geometry, ipc, launch, processes, run, signalOwned } from "./backends/linux";
import type { Session } from "./session";

export function probeViewerSocket(path: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let banner = "";
    socket.setTimeout(2000);
    socket.on("data", data => {
      banner += data.toString("ascii");
      if (banner.length < 12) return;
      socket.destroy();
      if (/^RFB \d{3}\.\d{3}\n/.test(banner)) resolve(true);
      else reject(new Error("Unexpected viewer socket protocol"));
    });
    socket.on("timeout", () => socket.destroy(new Error("Viewer socket handshake timed out")));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
    socket.on("end", () => {
      if (banner.length < 12) reject(new Error("Viewer socket closed before handshake"));
    });
  });
}

// Call under withSession so concurrent view commands cannot start duplicate servers.
export async function ensureViewServer(session: Session) {
  if (session.backend === "tart") throw new Error("Private read-only RFB streaming is unavailable for Tart guests");
  const socket = join(session.dir, "run", "view.sock");
  const control = join(session.dir, "run", "view-control.sock");
  if (await probeViewerSocket(socket)) return socket;
  if (!Bun.which("wayvnc", { PATH: session.env.PATH })) {
    throw new Error("Missing wayvnc in session PATH; install it and recreate the session");
  }
  await ipc(session, "", "get_version");
  await rm(socket, { force: true });
  await rm(control, { force: true });
  const pid = await launch([
    "wayvnc", "--config=/dev/null", "--disable-input", "--disable-resizing",
    "--output=HEADLESS-1", `--name=adm ${session.id}`, `--socket=${control}`, `unix:${socket}`,
  ], session, "wayvnc.log");
  try {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await probeViewerSocket(socket)) return socket;
      if (!processes(session.token).includes(pid)) break;
      await Bun.sleep(25);
    }
    throw new Error(`Viewer server not ready:\n${await readFile(join(session.dir, "wayvnc.log"), "utf8")}`);
  } catch (error) {
    signalOwned(pid, session.token, 9);
    throw error;
  }
}

export async function resetViewServer(session: Session) {
  const socket = join(session.dir, "run", "view.sock");
  if (!await probeViewerSocket(socket)) return;
  const control = join(session.dir, "run", "view-control.sock");
  await ipc(session, "", "get_version");
  await run(["wayvncctl", `--socket=${control}`, "wayvnc-exit"], session.env);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!await probeViewerSocket(socket)) return;
    await Bun.sleep(25);
  }
  throw new Error("WayVNC did not stop after output resize");
}

export async function stream(session: Session) {
  const socket = await ensureViewServer(session);
  return { protocol: "rfb", transport: "unix", socket, ...await geometry(session), readOnly: true } as const;
}

export async function view(session: Session) {
  if (session.backend === "tart") throw new Error("Standalone view is unavailable for Tart guests");
  if (!process.env.DISPLAY) {
    throw new Error("Run adm view from your desktop terminal (TigerVNC needs XWayland/X11)");
  }
  if (!Bun.which("vncviewer")) throw new Error("Missing vncviewer; run inside nix develop path:.");
  const socket = await ensureViewServer(session);
  const env = { ...process.env };
  // Only the viewer uses the caller's display; its state and lifecycle remain session-owned.
  for (const name of [
    "HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "AWI_SESSION_TOKEN",
  ]) {
    env[name] = session.env[name]!;
  }
  if (!env.XAUTHORITY && process.env.HOME) {
    const authority = join(process.env.HOME, ".Xauthority");
    if (await Bun.file(authority).exists()) env.XAUTHORITY = authority;
  }
  const pid = await launch([
    "vncviewer", "-ViewOnly", "-Shared", "-SecurityTypes=None",
    "-AcceptClipboard=0", "-SendClipboard=0", "-SendPrimary=0", "-SetPrimary=0",
    "-RemoteResize=0", socket,
  ], session, "viewer.log", env);
  return { pid, socket };
}
