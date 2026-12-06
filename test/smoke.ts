import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as workspace from "../src/workspace";

import { waitFile } from "./support";

const artifacts = await mkdtemp("/tmp/awi-smoke-");
const sessions: workspace.Session[] = [];
try {
  const first = await workspace.create();
  sessions.push(first);
  const second = await workspace.create();
  sessions.push(second);
  assert.notEqual(first.env.WAYLAND_DISPLAY, second.env.WAYLAND_DISPLAY);
  assert.notEqual(first.env.SWAYSOCK, second.env.SWAYSOCK);
  for (const session of sessions) {
    await workspace.exec(session, ["foot", "--config=/dev/null", "--title=AWI-input-probe", process.execPath, resolve("test/input-app.ts"), session.dir]);
    await waitFile(`${session.dir}/ready`);
  }
  await workspace.click(first, "100", "100");
  await waitFile(`${first.dir}/input`, text => text.includes("\x1b[<0;"));
  await workspace.type(first, "isolated-input");
  await waitFile(`${first.dir}/input`, text => text.includes("isolated-input"));
  await workspace.key(first, "ctrl+a");
  await workspace.key(first, "Return");
  const input = await waitFile(`${first.dir}/input`, text => text.includes("\x01") && text.includes("\r"));
  assert.equal(await readFile(`${second.dir}/input`, "utf8"), "", "Input leaked to another compositor");
  for (const session of sessions) {
    const path = `${artifacts}/${session.id}.png`;
    await workspace.screenshot(session, path);
    const png = await readFile(path);
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), workspace.width);
    assert.equal(png.readUInt32BE(20), workspace.height);
    await writeFile(`${artifacts}/${session.id}.log`, await readFile(`${session.dir}/compositor.log`));
  }
  await writeFile(`${artifacts}/input.json`, JSON.stringify(input));
  console.log(`PASS: two compositors, app, PNG, absolute click, literal text, chord, Return, and no cross-session input. Artifacts: ${artifacts}`);
} finally {
  for (const session of sessions) {
    await workspace.cleanup(session);
    assert.deepEqual(workspace.processes(session.token), [], "Session processes survived destroy");
  }
}
console.log("PASS: cleanup includes detached application descendants");
