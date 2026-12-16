import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { admClient, openPane, readRawFrame } from "../examples/pane-client";
import { probeViewerSocket } from "../src/view";
import { waitFile } from "./support";

const root = await mkdtemp("/tmp/adm-panes-");
process.env.ADM_RUNTIME_DIR = root;
delete process.env.DISPLAY;
delete process.env.WAYLAND_DISPLAY;
const adm = admClient(process.env.ADM_EXECUTABLE ? [resolve(process.env.ADM_EXECUTABLE)] : [process.execPath, "src/cli.ts"]);
const panes: Awaited<ReturnType<typeof openPane>>[] = [];
try {
  panes.push(await openPane(adm, ["--name", "pane-first", "--width", "800", "--height", "500"]));
  panes.push(await openPane(adm, ["--name", "pane-second", "--width", "640", "--height", "400"]));
  const [first, second] = panes as [typeof panes[number], typeof panes[number]];
  await assert.rejects(adm("create", "--name", "pane-first"));
  for (const pane of panes) {
    const { id, directory, width, height } = pane.session;
    assert.equal((await adm("info", id)).status, "running");
    const stream = await pane.stream();
    assert.equal(stream.readOnly, true);
    assert.equal(stream.transport, "unix");
    assert.equal((await stat(join(directory, "run"))).mode & 0o777, 0o700);
    const frame = { width, height, pixels: width * height };
    assert.deepEqual(await readRawFrame(stream.socket), frame);
    assert.deepEqual(await readRawFrame((await pane.stream()).socket), frame);
    await assert.rejects(stat(join(directory, "viewer.log")), { code: "ENOENT" });
    await pane.exec(resolve("test"), ["foot", "--config=/dev/null", "--title=pane-probe", process.execPath, "input-app.ts", directory]);
    await waitFile(join(directory, "ready"));
    const window = await adm("wait-window", id, "--title", "pane-probe");
    assert.equal(window.visible, true);
    const png = join(root, `${id}.png`);
    await adm("window", "screenshot", id, String(window.id), png);
    const captured = await readFile(png);
    assert.equal(captured.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(captured.readUInt32BE(16), window.bounds.width);
  }
  const firstStream = await first.stream();
  const secondStream = await second.stream();
  assert.notEqual(firstStream.socket, secondStream.socket);
  await first.click(100, 100);
  await first.type("first-only");
  await waitFile(join(first.session.directory, "input"), text => text.includes("first-only"));
  assert.equal(await readFile(join(second.session.directory, "input"), "utf8"), "");
  await adm("clipboard", "write", first.session.id, "--private\n");
  await readRawFrame(firstStream.socket, "ignored RFB clipboard write");
  assert.deepEqual(await adm("clipboard", "read", first.session.id), { text: "--private\n" });
  assert.deepEqual(await adm("clipboard", "read", second.session.id), { text: null });
  await adm("clipboard", "clear", first.session.id);
  assert.deepEqual(await adm("clipboard", "read", first.session.id), { text: null });
  await adm("resize", first.session.id, "900", "550");
  assert.deepEqual(await readRawFrame((await first.stream()).socket), { width: 900, height: 550, pixels: 900 * 550 });
  await first.close();
  panes.shift();
  assert.equal(await probeViewerSocket(firstStream.socket), false);
  assert.equal(await probeViewerSocket(secondStream.socket), true);
  await second.type("still-running");
  await waitFile(join(second.session.directory, "input"), text => text.includes("still-running"));
  console.log("PASS: private two-pane ownership, Raw RFB frame/reconnect/resize, cwd launch, window capture, clipboard and input isolation, cleanup");
} finally {
  const cleanup = await Promise.allSettled(panes.map(pane => pane.close()));
  const failures = cleanup.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  if (failures.length) throw new AggregateError(failures, `Retry cleanup in ${root}`);
  await rm(root, { force: true, recursive: true });
}
