import { connect } from "node:net";
import { run } from "../src/backends/linux";

export function admClient(executable: string[]) {
  return async (...args: string[]) => {
    try { return JSON.parse(await run([...executable, ...args], process.env)); }
    catch (error) { throw new Error(`adm ${args[0]}: ${(error as Error).message}`, { cause: error }); }
  };
}
type Client = ReturnType<typeof admClient>;

export async function openPane(adm: Client, options: string[] = []) {
  const session = await adm("create", ...options);
  const stream = () => adm("stream", session.id);
  const close = () => adm("destroy", session.id);
  try {
    await stream();
  } catch (error) {
    try { await close(); }
    catch (teardown) { throw new AggregateError([error, teardown], `Retry destroying ${session.id}`); }
    throw error;
  }
  return {
    session, stream, close,
    exec: (cwd: string, argv: string[]) => adm("exec", "--cwd", cwd, session.id, ...argv),
    click: (x: number, y: number) => adm("click", session.id, String(x), String(y)),
    type: (text: string) => adm("type", session.id, text),
  };
}

// A bounded one-frame RFB client for the integration check; production panes need a full decoder.
export async function readRawFrame(path: string, clipboardProbe?: string) {
  const socket = connect(path);
  socket.setTimeout(8000, () => socket.destroy(new Error("RFB frame timed out")));
  const chunks = socket[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  const read = async (bytes: number) => {
    if (bytes < 0 || bytes > 8192 * 8192 * 4) throw new Error("Invalid RFB payload size");
    const result = Buffer.alloc(bytes);
    let written = 0;
    while (written < bytes) {
      if (!pending.length) {
        const next = await chunks.next();
        if (next.done) throw new Error("RFB socket closed");
        pending = next.value;
      }
      const take = Math.min(pending.length, bytes - written);
      pending.copy(result, written, 0, take);
      written += take;
      pending = pending.subarray(take);
    }
    return result;
  };
  try {
    const version = await read(12);
    if (version.toString() !== "RFB 003.008\n") throw new Error("Expected RFB 3.8");
    socket.write(version);
    if (!(await read((await read(1))[0]!)).includes(1)) throw new Error("RFB None security unavailable");
    socket.write(Buffer.from([1]));
    if ((await read(4)).readUInt32BE() !== 0) throw new Error("RFB initialization rejected");
    socket.write(Buffer.from([1])); // Shared client.
    const init = await read(24);
    const width = init.readUInt16BE(0);
    const height = init.readUInt16BE(2);
    const bytesPerPixel = init[4]! / 8;
    if (![1, 2, 4].includes(bytesPerPixel)) throw new Error("Unsupported RFB pixel format");
    await read(init.readUInt32BE(20));
    socket.write(Buffer.from([2, 0, 0, 1, 0, 0, 0, 0])); // Only Raw encoding (0).
    if (clipboardProbe !== undefined) {
      const text = Buffer.from(clipboardProbe);
      const header = Buffer.alloc(8);
      header[0] = 6; // ClientCutText: used only to verify isolation in the smoke test.
      header.writeUInt32BE(text.length, 4);
      socket.write(Buffer.concat([header, text]));
    }
    const request = Buffer.alloc(10);
    request[0] = 3;
    request.writeUInt16BE(width, 6);
    request.writeUInt16BE(height, 8);
    socket.write(request);
    const update = await read(4);
    if (update[0] !== 0) throw new Error("Expected an RFB framebuffer update");
    let pixels = 0;
    for (let index = 0; index < update.readUInt16BE(2); index++) {
      const rect = await read(12);
      if (rect.readInt32BE(8) !== 0) throw new Error("Expected a Raw rectangle");
      const area = rect.readUInt16BE(4) * rect.readUInt16BE(6);
      await read(area * bytesPerPixel);
      pixels += area;
    }
    return { width, height, pixels };
  } finally { socket.destroy(); }
}
