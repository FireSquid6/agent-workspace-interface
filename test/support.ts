import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

// Synchronize on file events; the timeout is only a hung-smoke watchdog.
export function waitFile(path: string, matches = (_text: string) => true) {
  return new Promise<string>((resolve, reject) => {
    const watcher = watch(dirname(path), () => { void check(); });
    const watchdog = setTimeout(() => finish(new Error(`No expected app event: ${path}`)), 30000);
    function finish(error?: Error, text?: string) {
      clearTimeout(watchdog);
      watcher.close();
      if (error) reject(error); else resolve(text!);
    }
    async function check() {
      try {
        const text = await readFile(path, "utf8");
        if (matches(text)) finish(undefined, text);
      } catch (error: any) { if (error.code !== "ENOENT") finish(error); }
    }
    void check();
  });
}
