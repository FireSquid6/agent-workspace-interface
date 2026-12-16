# Herdr desktop pane contract

ADM depends on neither Herdr app nor `hc`. Herdr supplies action registration,
pane layout/rendering, authentication and approvals, ownership mapping,
revocation, remote routing, and backend capability checks. Actual `hc desktop`
and native pane code belong in separate Herdr checkouts. This contract is for
trusted local clients; do not forward a raw ADM socket to another machine.

1. **Open:** Use a dedicated short mode-0700 `ADM_RUNTIME_DIR`, preserved across
   app restarts. Allocate a unique name and journal the intended create before
   invoking `adm create --name NAME`. Save the returned `id`, `directory`, and
   ownership state. A duplicate does not authorize adoption. Keep an explicit
   mapping and only recover sessions recorded by your own transaction/registry.
   `info` succeeds for readable stopped/incomplete sessions; a missing directory
   fails. Do not treat every nonzero exit as missing; inspect the owned path and
   handle failures/retry without adopting arbitrary `list` entries.
2. **Show:** Query `capabilities` first. Call `adm stream ID` for RFB 3.8 on a Unix
   socket using shared-client mode. No VNC password is expected on this
   user-private Linux endpoint. The server is read-only; do not send clipboard,
   pointer, keyboard, or resize messages over RFB. Advertise only encodings the
   renderer supports. Raw is verified; a production decoder can negotiate more.
   Fit/letterbox the image, use native pixel coordinates for input, reconnect
   using `adm stream ID` after disconnect/explicit resize. Closing a renderer or
   hiding a pane does not destroy the workspace.
3. **Operate:** `adm exec --cwd /absolute/project ID PROGRAM ARG...` forwards an
   argv array; no shell is inserted. Await application/window readiness before
   using input. Open `adm control ID` once and keep the [v1 control](control.md)
   connection while active. Window subscriptions and RFB are separate channels.
   Do not send the invoking agent's arbitrary host env to an app.
4. **Authorize:** A pane ID is not a grant. Herdr must authorize creator access,
   approvals to attach, and exclusive human takeover. Stop routing input from
   the previous owner, call `input.release` or disconnect that owner's RPC
   connection, then grant the new owner. The control service additionally
   prevents interference while a public RPC connection holds inputs. Keep
   observe/no-input as default and provide emergency revoke. Keep clipboard
   scoped to the target pane; never synchronize with the human clipboard by
   default.
5. **Close:** Warn before destruction. Stop streaming and release controller
   inputs, then `adm destroy ID` for the exact owned ID. If open fails after
   create, destroy just that new session. Retain the mapping if teardown
   fails, retry explicitly, and never sweep unrelated sessions from `list`.
   Restart is a destructive close and new create, not a reuse of private state.

[`examples/pane-client.ts`](../examples/pane-client.ts) is an argv-only Bun client
and small Raw RFB reader used by the executable pane smoke. For example:

```ts
import { admClient, openPane, readRawFrame } from "./examples/pane-client";
import { ControlClient } from "./src/control-client";

const adm = admClient(["/absolute/path/to/adm"]);
const pane = await openPane(adm, ["--name", "pane-example"]);
let controller: ControlClient | undefined;
try {
  await pane.exec("/absolute/project", ["foot", "--config=/dev/null"]);
  await adm("wait-window", pane.session.id, "--app-id", "foot");
  const frame = await readRawFrame((await pane.stream()).socket);
  console.log(frame.width, frame.height);
  const endpoint = await adm("control", pane.session.id);
  controller = new ControlClient(endpoint.socket);
  await controller.call("input.click", { x: 100, y: 100 });
  await controller.call("input.type", { text: "hello from the pane" });
} finally {
  controller?.close();
  await pane.close();
}
```

Run `bun run smoke:pane` and `bun run smoke:control` in the pinned Nix shell;
set `ADM_EXECUTABLE=dist/adm` to test the compiled CLI. They use an isolated
namespace and verify real display, input, ownership, reconnect, and teardown.
A macOS Tart workspace can return a screenshot when guest permissions permit,
but must not be represented as a working RFB pane. Windows reports unavailable
for the production ADM lifecycle. Fail closed instead of finding a host display.
