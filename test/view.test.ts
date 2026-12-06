import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { probeViewerSocket } from "../src/view";

test.each([
  ["RFB 003.008\n", true],
  ["not a VNC server\n", false],
  ["RFB", false],
] as const)("viewer socket handshake: %s", async (banner, valid) => {
  const dir = await mkdtemp("/tmp/adm-socket-test-");
  const path = join(dir, "view.sock");
  const server = createServer(socket => { socket.end(banner); });
  try {
    expect(await probeViewerSocket(path)).toBe(false);
    server.listen(path);
    await once(server, "listening");
    if (valid) expect(await probeViewerSocket(path)).toBe(true);
    else await expect(probeViewerSocket(path)).rejects.toThrow();
  } finally {
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
    await rm(dir, { recursive: true, force: true });
  }
});
