import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const directory = process.argv[2]!;
process.stdin.setRawMode(true);
writeFileSync(`${directory}/input`, "");
let startup = "";
let ready = false;
process.stdin.on("data", data => {
  if (!ready) {
    startup += data.toString();
    if (startup.includes("\x1b[0n")) {
      ready = true;
      writeFileSync(`${directory}/ready`, String(child.pid));
    }
    return;
  }
  appendFileSync(`${directory}/input`, data);
  process.stdout.write("input received\r\n");
});
// A detached descendant must still be found and removed on destroy.
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 100000)"], {
  detached: true, stdio: "ignore", env: process.env,
});
child.unref();
// A terminal status reply proves the mouse-reporting setup has been consumed.
process.stdout.write("\x1b[?1000h\x1b[?1006hAWI input probe\r\n\x1b[5n");
