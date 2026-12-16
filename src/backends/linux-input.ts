import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { dimensions, type Session } from "../session";
import { coordinates, key, type } from "./linux";

const physicalKeys = new Map<string, number>();
for (const [start, names] of [
  [1, "Escape 1 2 3 4 5 6 7 8 9 0 minus equal BackSpace Tab q w e r t y u i o p bracketleft bracketright Return Control_L"],
  [30, "a s d f g h j k l semicolon apostrophe grave Shift_L backslash z x c v b n m comma period slash Shift_R KP_Multiply Alt_L space Caps_Lock"],
  [59, "F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 Num_Lock Scroll_Lock KP_Home KP_Up KP_Prior KP_Subtract KP_Left KP_Begin KP_Right KP_Add KP_End KP_Down KP_Next KP_Insert KP_Delete"],
  [87, "F11 F12"], [96, "KP_Enter Control_R KP_Divide Print Alt_R"],
  [102, "Home Up Prior Left Right End Down Next Insert Delete"], [125, "Super_L Super_R Menu"],
] as const) {
  names.split(" ").forEach((name, offset) => physicalKeys.set(name, start + offset));
}
const aliases: Record<string, string> = { Page_Up: "Prior", Page_Down: "Next", Meta_L: "Super_L", Meta_R: "Super_R" };
const modifiers: Record<string, string> = { shift: "Shift_L", ctrl: "Control_L", alt: "Alt_L", logo: "Super_L" };

function keyCode(name: string) {
  const code = physicalKeys.get(aliases[name] ?? name);
  if (!code) throw new Error(`Unsupported held key ${name}; use a US physical XKB keysym (e.g. a, Return, Shift_L)`);
  return code;
}

export const buttons = ["left", "middle", "right"] as const;
export type Button = typeof buttons[number];
export type State = "up" | "down";
const buttonCode = (button: Button) => buttons.indexOf(button);

const motion = 1, buttonEvent = 2, scrollEvent = 3, keyEvent = 4, releaseEvent = 5;
type Event = [number, ...number[]];

class NativeSeat {
  private socket?: Socket;
  private response?: { remaining: number; finish: (error?: Error) => void };

  constructor(private path: string, private reset: () => void) {}

  private connect() {
    const socket = createConnection(this.path);
    const disconnected = (error: Error) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.reset();
      this.response?.finish(error);
    };
    socket.on("error", disconnected);
    socket.on("close", () => disconnected(new Error("Private input seat disconnected")));
    socket.on("data", chunk => {
      const response = this.response;
      if (!response || !Buffer.isBuffer(chunk) || chunk.length > response.remaining || chunk.some(byte => byte !== 1)) {
        socket.destroy(new Error("Private input seat rejected the event"));
        return;
      }
      response.remaining -= chunk.length;
      if (!response.remaining) response.finish();
    });
    return socket;
  }

  send(events: Event[]) {
    if (!events.length) return Promise.resolve();
    if (this.response) throw new Error("Concurrent native input requests");
    const socket = this.socket ??= this.connect();
    const wordsPerEvent = 5;
    const wordSize = 4;
    const packet = Buffer.alloc(events.length * wordsPerEvent * wordSize);
    events.forEach((event, index) => event.forEach((word, field) => {
      packet.writeInt32LE(word, (index * wordsPerEvent + field) * wordSize);
    }));
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => socket.destroy(new Error("Private input seat timed out")), 5000);
      this.response = { remaining: events.length, finish: error => {
        clearTimeout(timeout);
        this.response = undefined;
        if (error) reject(error);
        else resolve();
      } };
      socket.write(packet);
    });
  }

  close() { this.socket?.destroy(); }
}

export class InputSeat {
  private owner?: object;
  private held = new Set<string>();
  private native: NativeSeat;

  constructor(session: Session) {
    this.native = new NativeSeat(join(session.dir, "run", "input.sock"), () => this.reset());
  }

  private reset() { this.owner = undefined; this.held.clear(); }
  close() { this.native.close(); }

  private checkOwner(owner: object) {
    if (this.owner && this.owner !== owner) throw new Error("Another control client has held inputs");
  }

  private motion(session: Session, x: number, y: number): Event {
    const size = dimensions(session.size);
    coordinates(String(x), String(y), size);
    return [motion, x, y, size.width, size.height];
  }

  async move(owner: object, session: Session, x: number, y: number) {
    this.checkOwner(owner);
    await this.native.send([this.motion(session, x, y)]);
  }

  async click(owner: object, session: Session, x: number, y: number, button: Button = "left", count = 1) {
    this.checkOwner(owner);
    const code = buttonCode(button);
    if (this.held.has(`button:${code}`)) throw new Error("Click button is already held");
    const events: Event[] = [this.motion(session, x, y)];
    for (let index = 0; index < count; index++) events.push([buttonEvent, code, 1], [buttonEvent, code, 0]);
    await this.native.send(events);
  }

  async drag(owner: object, session: Session, x: number, y: number, toX: number, toY: number, button: Button = "left") {
    this.checkOwner(owner);
    const code = buttonCode(button);
    if (this.held.has(`button:${code}`)) throw new Error("Drag button is already held");
    await this.native.send([
      this.motion(session, x, y), [buttonEvent, code, 1], this.motion(session, toX, toY), [buttonEvent, code, 0],
    ]);
  }

  async scroll(owner: object, dx: number, dy: number) {
    this.checkOwner(owner);
    if (dx || dy) await this.native.send([[scrollEvent, dx, dy]]);
  }

  private async change(owner: object, operation: number, code: number, state: State) {
    this.checkOwner(owner);
    const identity = `${operation === keyEvent ? "key" : "button"}:${code}`;
    const down = state === "down";
    if (this.held.has(identity) === down) return;
    await this.native.send([[operation, code, Number(down)]]);
    if (down) this.held.add(identity);
    else this.held.delete(identity);
    this.owner = this.held.size ? owner : undefined;
  }

  button(owner: object, button: Button, state: State) { return this.change(owner, buttonEvent, buttonCode(button), state); }
  keyState(owner: object, key: string, state: State) { return this.change(owner, keyEvent, keyCode(key), state); }

  async key(owner: object, session: Session, chord: string) {
    this.checkOwner(owner);
    if (!this.held.size) return key(session, chord);
    const parts = chord.split("+");
    const name = parts.pop()!;
    if (parts.some(part => !Object.hasOwn(modifiers, part))) throw new Error("Invalid chord modifier");
    const code = keyCode(name);
    if (this.held.has(`key:${code}`)) throw new Error("Chord key is already held");
    const temporary = [...new Set(parts.map(part => keyCode(modifiers[part]!)))].filter(code => !this.held.has(`key:${code}`));
    await this.native.send([
      ...temporary.map((code): Event => [keyEvent, code, 1]), [keyEvent, code, 1], [keyEvent, code, 0],
      ...temporary.reverse().map((code): Event => [keyEvent, code, 0]),
    ]);
  }

  async type(owner: object, session: Session, text: string) {
    this.checkOwner(owner);
    if (this.held.size) throw new Error("Release held inputs before typing text");
    await type(session, text);
  }

  async release(owner: object) {
    if (this.owner !== owner) return;
    try { await this.native.send([[releaseEvent]]); }
    finally { this.reset(); }
  }
}
