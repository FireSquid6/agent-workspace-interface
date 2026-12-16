import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { admClient } from "../examples/pane-client";
import { ControlClient } from "../src/control-client";
import { waitFile } from "./support";

type Element = { name: string; role: string; ref: string; editable: boolean; children?: Element[] };
function search(nodes: Element[], name: string): Element | undefined {
  for (const node of nodes) {
    if (node.name === name) return node;
    const match = search(node.children ?? [], name);
    if (match) return match;
  }
}
const python = Bun.which("python3");
if (!python || !process.env.GI_TYPELIB_PATH) throw new Error("Run the GTK probe inside nix develop path:.");
const root = await mkdtemp("/tmp/adm-ax-");
process.env.ADM_RUNTIME_DIR = root;
const adm = admClient(process.env.ADM_EXECUTABLE ? [resolve(process.env.ADM_EXECUTABLE)] : [process.execPath, "src/cli.ts"]);
const session = await adm("create");
let client: ControlClient | undefined;
try {
  assert.equal((await adm("info", session.id)).capabilities.accessibility, true);
  const endpoint = await adm("control", session.id);
  client = new ControlClient(endpoint.socket);
  const report = join(session.directory, "report");
  const window = client.call("window.wait", { title: "ADM accessibility probe" });
  await adm("exec", session.id, "/usr/bin/env", `GI_TYPELIB_PATH=${process.env.GI_TYPELIB_PATH}`, "GTK_A11Y=atspi",
    python, resolve("test/accessibility-app.py"), report);
  await window;
  let entry: Element | undefined;
  let button: Element | undefined;
  const deadline = AbortSignal.timeout(10000); // Only a hung app/registry watchdog; retry on observed registration state.
  do {
    deadline.throwIfAborted();
    const { nodes } = await client.call<{ nodes: Element[] }>("accessibility.snapshot");
    entry = search(nodes, "Probe entry");
    button = search(nodes, "Commit probe");
  } while (!entry || !button);
  assert.equal((await client.call<Element>("accessibility.inspect", { ref: entry.ref })).editable, true);
  await client.call("accessibility.fill", { ref: entry.ref, text: "AX only: λ" });
  await adm("accessibility", "click", session.id, button.ref);
  assert.equal(await waitFile(report, text => text === "AX only: λ"), "AX only: λ");
  await assert.rejects(client.call("accessibility.inspect", { ref: "made-up" }));
  console.log("PASS: GTK AT-SPI snapshot, inspect, fill and click through CLI/RPC in a private session");
} catch (error) {
  console.error(await adm("logs", session.id, "apps"));
  throw error;
} finally {
  client?.close();
  await adm("destroy", session.id);
  await rm(root, { force: true, recursive: true });
}