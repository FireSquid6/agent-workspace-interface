import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { waitFile } from "./support";

const image = process.env.ADM_MACOS_TEST_IMAGE;
if (process.platform !== "darwin" || process.arch !== "arm64" || !image || !isAbsolute(image)) {
  throw new Error("Requires Apple silicon and explicit ADM_MACOS_TEST_IMAGE=/absolute/prepared.tvm; no fallback");
}
const root = await mkdtemp("/tmp/adm-mac-test-");
const runtime = join(root, "runtime");
const executable = resolve(process.env.ADM_EXECUTABLE ?? "dist/adm");
const adm = async (...args: string[]) => {
  const child = Bun.spawn([executable, ...args], {
    env: { ...process.env, ADM_RUNTIME_DIR: runtime }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(`adm ${args[0]} (${code}): ${stderr}`);
  return JSON.parse(stdout);
};
const owned: string[] = [];
const suspend = process.env.ADM_MACOS_TEST_SUSPEND === "1";
try {
  for (const name of ["first", "second"]) {
    const directory = join(root, name);
    await mkdir(directory, { mode: 0o700 });
    const session = await adm("create", "--image", image, "--project", directory, "--name", name,
      ...(suspend && name === "first" ? ["--suspendable"] : []));
    owned.push(session.id);
    const info = await adm("info", session.id);
    assert.equal(info.backend, "tart");
    assert.equal(info.status, "running");
    assert.equal(info.capabilities.stream, false);
    const literal = `--${name}; not shell syntax`;
    await adm("exec", "--cwd", directory, session.id, "/bin/sh", "-c", 'printf "%s" "$1" > result', "probe", literal);
    assert.equal(await waitFile(join(directory, "result"), text => text === literal), literal);
    await assert.rejects(adm("stream", session.id), /unavailable/);
    assert.equal(info.capabilities.screenshot, true, "Grant Screen Recording to the guest helper in the prepared test image");
    const screenshot = join(directory, "guest.png");
    await adm("screenshot", session.id, screenshot);
    const png = await readFile(screenshot);
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), info.width);
    assert.equal(png.readUInt32BE(20), info.height);
    assert.equal(info.capabilities.accessibility, true, "Grant Accessibility to the helper inside the test guest");
    assert.ok(Array.isArray((await adm("accessibility", "snapshot", session.id)).nodes));
  }
  if (suspend) {
    assert.equal((await adm("suspend", owned[0]!)).status, "suspended");
    assert.equal((await adm("resume", owned[0]!)).status, "running");
  }
  await adm("destroy", owned[0]!);
  owned.shift();
  assert.equal((await adm("info", owned[0]!)).status, "running");
  console.log("PASS: two macOS guests, shares, argv, captures/AX, and independent teardown");
} finally {
  const results = await Promise.allSettled(owned.map(id => adm("destroy", id)));
  const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  if (failures.length) throw new AggregateError(failures, `Retry teardown for this test under ${runtime}`);
  const remaining = await readdir(runtime).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  });
  if (remaining.length) throw new Error(`Incomplete test workspaces retained under ${runtime}`);
  await rm(root, { recursive: true, force: true });
}