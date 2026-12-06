import { mkdir } from "node:fs/promises";

if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) {
  throw new Error("Build adm on Linux x64 or arm64; the embedded input helper must match the host");
}
const helper = Bun.which("awi-input-seat");
if (!helper) throw new Error("Missing awi-input-seat; build inside nix develop path:.");
const bytes = await Bun.file(helper).arrayBuffer();
await mkdir("dist", { recursive: true });
const result = await Bun.build({
  entrypoints: ["src/cli.ts"],
  compile: {
    target: process.arch === "x64" ? "bun-linux-x64" : "bun-linux-arm64",
    executablePath: process.env.ADM_BUN_EXECUTABLE || process.execPath,
    outfile: "dist/adm",
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
  define: { ADM_INPUT_SEAT_BASE64: JSON.stringify(Buffer.from(bytes).toString("base64")) },
  minify: true,
});
if (!result.success) throw new AggregateError(result.logs, "adm build failed");
console.log("Built dist/adm (Bun runtime and static input helper included)");
