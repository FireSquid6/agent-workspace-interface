import { mkdir } from "node:fs/promises";

const { platform, arch } = process;
if (!["linux", "darwin", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) {
  throw new Error("Build adm natively on x64 or arm64 Linux, macOS, or Windows");
}
const target = `bun-${platform === "win32" ? "windows" : platform}-${arch}` as Bun.Build.CompileTarget;
const outfile = platform === "win32" ? "dist/adm.exe" : "dist/adm";
const define: Record<string, string> = { ADM_COMPILED: "true" };
if (platform === "linux") {
  const helper = Bun.which("awi-input-seat");
  if (!helper) throw new Error("Missing awi-input-seat; build inside nix develop path:.");
  const bytes = await Bun.file(helper).arrayBuffer();
  define.ADM_INPUT_SEAT_BASE64 = JSON.stringify(Buffer.from(bytes).toString("base64"));
}
await mkdir("dist", { recursive: true });
const result = await Bun.build({
  entrypoints: ["src/cli.ts"],
  compile: {
    target,
    executablePath: process.env.ADM_BUN_EXECUTABLE || process.execPath,
    outfile,
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
  define,
  minify: true,
});
if (!result.success) throw new AggregateError(result.logs, "adm build failed");
console.log(`Built ${outfile}${platform === "linux" ? " (static Wayland input helper included)" : ""}`);
