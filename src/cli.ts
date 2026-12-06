import { resolve } from "node:path";
import * as workspace from "./workspace";
import { view } from "./view";
import { version } from "../package.json";

const usage = `Usage: adm create
       adm list
       adm view SESSION
       adm exec SESSION COMMAND [ARG...]
       adm screenshot SESSION FILE.png
       adm click SESSION X Y [left|middle|right]
       adm type SESSION TEXT
       adm key SESSION [ctrl+alt+shift+logo+]KEYSYM
       adm destroy SESSION`;

try {
  const [command, id, ...args] = process.argv.slice(2);
  if ((command === "--help" || command === "help") && !id) {
    console.log(usage);
  } else if (command === "--version" && !id) {
    console.log(version);
  } else if (command === "list" && !id) {
    console.log(JSON.stringify(await workspace.list()));
  } else if (command === "create" && !id) {
    const session = await workspace.create();
    console.log(JSON.stringify({ id: session.id, directory: session.dir, width: workspace.width, height: workspace.height }));
  } else if (id) {
    const result = await workspace.withSession(id, async session => {
      switch (command) {
        case "exec": return { pid: await workspace.exec(session, args) };
        case "view":
          if (args.length) break;
          return view(session);
        case "screenshot":
          if (args.length !== 1) break;
          await workspace.screenshot(session, resolve(args[0]!));
          return { path: resolve(args[0]!) };
        case "click":
          if (args.length < 2 || args.length > 3) break;
          await workspace.click(session, args[0]!, args[1]!, args[2]);
          return { ok: true };
        case "type":
          if (args.length !== 1) break;
          await workspace.type(session, args[0]!);
          return { ok: true };
        case "key":
          if (args.length !== 1) break;
          await workspace.key(session, args[0]!);
          return { ok: true };
        case "destroy":
          if (args.length) break;
          await workspace.cleanup(session);
          return { ok: true };
      }
      throw new Error(usage);
    });
    console.log(JSON.stringify(result));
  } else throw new Error(usage);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
