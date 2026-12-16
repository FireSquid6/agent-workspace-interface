# ADM control protocol v1 (Linux)

`adm control SESSION` returns:

```json
{"protocol":"jsonrpc-2.0","framing":"ndjson","transport":"unix","socket":"/tmp/awi-1000/s-ABC123/run/control.sock"}
```

Open the private Unix stream socket. Send one UTF-8 JSON-RPC 2.0 request per
newline, with an integer or string `id` and object `params` (omit it for `{}`).
Read one response or server notification per newline. There is no batch or
client notification mode. Requests and write backlog are bounded to 1 MiB;
limit outstanding requests and drain replies. The server can return results
out of order, notably for `window.wait`, so correlate by ID. Example:

```text
{"jsonrpc":"2.0","id":1,"method":"input.move","params":{"x":320,"y":200}}
{"jsonrpc":"2.0","id":1,"result":{"ok":true}}
```

Malformed JSON, invalid requests, unknown methods and invalid parameter shapes
use `-32700`, `-32600`, `-32601`, and `-32602` respectively. Failed operations
(use of a stale window, input held by another connection, lock contention,
and so on) use `-32000`; do not match error text to infer ownership or replay a
non-idempotent operation automatically. Socket loss means in-flight operations
may have taken effect; inspect current state after reconnecting. Listen to
`window.error` and resubscribe or reconnect if the compositor subscription
fails.

| Method | Params | Result |
|---|---|---|
| `session.info` / `session.stream` / `session.processes` | `{}` | Same as CLI |
| `session.exec` | `argv: string[]`, optional absolute `cwd` | `{pid}` |
| `session.resize` | `width`, `height` | Session summary; reopen stream |
| `session.screenshot` | absolute `path` | `{path}` |
| `session.logs` | optional `log`, `bytes` | `{log,text,truncated}` |
| `input.move` | `x`, `y` | `{ok:true}` |
| `input.click` | `x`, `y`, optional `button`, `count` (1 or 2) | `{ok:true}` |
| `input.drag` | `x`, `y`, `toX`, `toY`, optional `button` | `{ok:true}` |
| `input.scroll` | `dx`, `dy` (signed wheel steps, −120 to 120) | `{ok:true}` |
| `input.button` | `button`, `state` (`down` or `up`) | `{ok:true}` |
| `input.key` | `chord` (XKB) | `{ok:true}` |
| `input.keyState` | `key` (US physical XKB name), `state` | `{ok:true}` |
| `input.type` | `text` | `{ok:true}` |
| `input.release` | `{}` | `{ok:true}` |
| `clipboard.read` / `.clear` | `{}` | `{text: string\|null}` / `{ok:true}` |
| `clipboard.write` | `text` | `{ok:true}` |
| `window.list` | `{}` | Window array, including scratchpad windows |
| `window.action` | `id`, `action`, optional `values` | `{ok:true}` |
| `window.capture` | `id`, absolute `path` | `{path}` |
| `window.wait` | any of `id`, `pid`, `appId`, `title`, optional `timeout` (ms) | Visible window |
| `window.subscribe` / `.unsubscribe` | `{}` | `{ok:true}` |
| `accessibility.snapshot` | `{}` | `{nodes,truncated}` |
| `accessibility.inspect` / `.click` | `ref` | Element / `{ok:true}` |
| `accessibility.fill` | `ref`, `text` | `{ok:true}` |

Window actions: `focus`, `maximize`, `minimize`, `restore`, `fullscreen`,
`close`, `move`, `resize`. `values` is `[x,y]` for move, `[width,height]` for
resize, or `[0]`/`[1]` for fullscreen (defaults to on). Window IDs are local to
one session. Captures are compositor crops. The wait matches all supplied
selectors; title is a substring, application ID is exact, no regex.

After subscribing, `window.event` notifications have `params: {change,window}`,
where `window` includes `id`, `title`, `appId`, `pid`, `bounds`, `focused`, and
`fullscreen`. Events are lifecycle/invalidation hints, not a complete tree or
a frame stream. Call `window.list` for authoritative state and after reconnect.
A subscribe acknowledgment precedes events. A client should subscribe before its
initial list and reconcile notifications arriving while the list is in flight.

Coordinates use native pixels, not pane positions. Buttons are `left`, `middle`
or `right`. Sending down claims ownership while any keys or buttons remain
held. Other connections cannot interfere until release. `input.release` clears
only that connection's held input. Disconnect releases it, including if the
client crashes; losing the ADM control server also causes the native seat to
release. The separate standalone CLI can explicitly latch input across command
invocations, and provides `release-input` for its own latches. Integrators
should never use the CLI latch as a persistent pointer/key transport.

The endpoint can launch trusted programs and write requested paths; it is not a
sandbox. It is session-bound, user-private, and not a network service. Approval,
exclusive control arbitration, remote authentication, and pane ownership are
caller responsibilities. Availability is reported per feature: Windows and
macOS do not advertise this ADM socket until supported.
