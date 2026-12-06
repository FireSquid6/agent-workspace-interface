import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ipc, list, processes, run, type Session } from "../src/workspace";
import { ensureViewServer, probeViewerSocket } from "../src/view";
import { waitFile } from "./support";

if (process.env.ADM_VIEW_SMOKE !== "1") throw new Error("Use bun run smoke:view to create an isolated Xvfb display; never use the live desktop for this test");
const executable = resolve(process.env.ADM_EXECUTABLE || "dist/adm");
const cli = async (...args: string[]) => JSON.parse(await run([executable, ...args], process.env));
const created = await cli("create");
const session = JSON.parse(await readFile(join(created.directory, "session.json"), "utf8")) as Session;
const artifacts = await mkdtemp("/tmp/adm-view-smoke-");
try {
  assert.ok((await stat(join(session.dir, "input-seat"))).isFile(), "Compiled adm must include its input helper");
  const listed = await cli("list");
  assert.equal(listed.find((item: { id: string }) => item.id === session.id)?.status, "running");
  const first = await cli("view", session.id);
  assert.ok((await stat(first.socket)).isSocket());
  await waitFile(join(session.dir, "viewer.log"), text => text.includes("Enabling continuous updates"));
  const clients = await run([
    "wayvncctl", `--socket=${join(session.dir, "run", "view-control.sock")}`, "--json", "client-list",
  ], session.env);
  assert.equal(JSON.parse(clients).length, 1);
  const before = processes(session.token);
  assert.equal(await ensureViewServer(session), first.socket);
  assert.deepEqual(processes(session.token), before, "Reopening should reuse the server");
  // Read-only is enforced server-side, not just a viewer preference.
  const commands = await Promise.all(before.map(pid => readFile(`/proc/${pid}/cmdline`, "utf8")));
  assert.ok(commands.some(command => command.includes("\0--disable-input\0") && command.includes(`unix:${first.socket}`)));
  const argumentsText = await readFile(`/proc/${first.pid}/cmdline`, "utf8");
  for (const flag of ["-ViewOnly", "-AcceptClipboard=0", "-SendClipboard=0", "-RemoteResize=0"]) {
    assert.ok(argumentsText.includes(flag));
  }
  process.kill(first.pid, "SIGTERM");
  await ipc(session, "", "get_version");
  assert.equal(await probeViewerSocket(first.socket), true, "Closing a viewer must not stop the workspace");
  await writeFile(join(artifacts, "viewer.log"), await readFile(join(session.dir, "viewer.log")));
  await writeFile(join(artifacts, "wayvnc.log"), await readFile(join(session.dir, "wayvnc.log")));
  await writeFile(join(artifacts, "clients.json"), clients);
  console.log(`PASS: native viewer on isolated Xvfb, Unix socket only, reusable server, close keeps workspace alive. Artifacts: ${artifacts}`);
} catch (error) {
  for (const log of ["viewer.log", "wayvnc.log"]) {
    const path = join(session.dir, log);
    if (await Bun.file(path).exists()) console.error(`${log}:\n${await readFile(path, "utf8")}`);
  }
  throw error;
} finally { await cli("destroy", session.id); }
assert.deepEqual(processes(session.token), []);
assert.equal((await list()).some(item => item.id === session.id), false);
console.log("PASS: viewer/server cleanup and session list removal");
