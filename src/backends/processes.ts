import { dlopen, read } from "bun:ffi";
import { readFileSync, readdirSync } from "node:fs";

function owned(pid: number, token: string) {
  try {
    const env = readFileSync(`/proc/${pid}/environ`, "utf8");
    return env.split("\0").includes(`AWI_SESSION_TOKEN=${token}`);
  } catch (error) {
    if (["ENOENT", "ESRCH", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

export function processes(token: string) {
  const pids = readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number);
  return pids.filter(pid => owned(pid, token));
}

const symbols = {
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  __errno_location: { args: [], returns: "ptr" },
  close: { args: ["i32"], returns: "i32" },
} as const;
let libc: ReturnType<typeof dlopen<typeof symbols>> | undefined;
const noSuchProcess = 3;

function api() { return (libc ??= dlopen("libc.so.6", symbols)).symbols; }

export function checkProcessCleanup() {
  const { pidfd_open, close } = api();
  const fd = pidfd_open(process.pid, 0);
  if (fd < 0) throw new Error("Linux pidfd support is required for safe session cleanup");
  close(fd);
}

export function signalOwned(pid: number, token: string, signal: 9 | 15) {
  if (pid === process.pid) throw new Error("Refusing to signal the caller");
  const { pidfd_open, pidfd_send_signal, __errno_location, close } = api();
  const errno = () => read.i32(__errno_location()!, 0);
  const fd = pidfd_open(pid, 0);
  if (fd < 0) {
    const code = errno();
    if (code === noSuchProcess) return;
    throw new Error(`Cannot open session pidfd (errno ${code}); state preserved`);
  }
  try {
    // Pin the task before rechecking ownership. A recycled numerical PID cannot be signaled by this fd.
    if (!owned(pid, token)) return;
    if (pidfd_send_signal(fd, signal, null, 0) !== 0) {
      const code = errno();
      if (code !== noSuchProcess) {
        throw new Error(`Cannot signal session task (errno ${code}); state preserved`);
      }
    }
  } finally { close(fd); }
}
