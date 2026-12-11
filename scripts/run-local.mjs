import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { loadLocalEnvironment } from "../local-server/env-loader.mjs";
import { resolveUserLocalOcrDefaults } from "./local-ocr-config.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fullRuntime = process.argv.includes("--full");
const brokerMode = process.argv.includes("--broker");
const modeEnv = brokerMode ? { BROKERDESK_MODE: "broker", NEXT_PUBLIC_BROKERDESK_MODE: "broker" } : { BROKERDESK_MODE: "auditor", NEXT_PUBLIC_BROKERDESK_MODE: "auditor" };
async function windowsLocalOcrDefaults(env = process.env) {
  if (process.platform !== "win32") return {};
  // Check the same project overrides as the backend without forwarding other file settings.
  const configured = { ...env };
  loadLocalEnvironment({ environment: configured, warn: () => {} });
  const userOcr = await resolveUserLocalOcrDefaults(configured);
  if (Object.keys(userOcr).length) return userOcr;
  if (["BROKERDESK_LOCAL_OCR_PROVIDER","BROKERDESK_RAPIDOCR_PYTHON","BROKERDESK_RAPIDOCR_MODELS","BROKERDESK_TESSERACT_EXE","TESSDATA_PREFIX"].some(key => configured[key] !== undefined)) return {};
  const local = env.LOCALAPPDATA;
  if (!local || !isAbsolute(local)) return {};
  const install = join(local, "BrokerDeskTools", "tesseract-5.5.5", "env");
  const binary = join(install, "Library", "bin", "tesseract.exe");
  const tessdata = join(install, "share", "tessdata");
  const isFile = (file) => statSync(file, { throwIfNoEntry: false })?.isFile();
  try {
    if (!isFile(binary) || !isFile(join(tessdata, "eng.traineddata"))) return {};
  } catch {
    return {};
  }
  return { BROKERDESK_TESSERACT_EXE: binary, TESSDATA_PREFIX: tessdata };
}
// An explicit test/local port permits an isolated launcher without changing the daily default.
const frontendPort = process.env.BROKERDESK_LOCAL_FRONTEND_PORT;
if (frontendPort !== undefined && (!/^\d+$/.test(frontendPort) || Number(frontendPort) < 1024 || Number(frontendPort) > 65535))
  throw new Error("BROKERDESK_LOCAL_FRONTEND_PORT must be a port from 1024 to 65535.");
const frontendArgs = frontendPort ? ["--port", frontendPort, "--hostname", "127.0.0.1"] : [];
const children = [
  spawn(process.execPath, ["local-server/server.mjs"], { cwd: root, stdio: "inherit", windowsHide: true, env: { ...process.env, ...modeEnv, ...await windowsLocalOcrDefaults() } }),
  spawn(process.execPath, ["scripts/run-framework.mjs", "dev", ...frontendArgs], { cwd: root, stdio: "inherit", windowsHide: true, env: { ...process.env, ...modeEnv, ...(fullRuntime ? {} : { BROKERDESK_FAST_LOCAL: "true" }) } }),
];
function stop(code = 0) { for (const child of children) if (!child.killed) child.kill(); process.exit(code); }
for (const child of children) child.on("exit", (code) => { if (code && code !== 0) stop(code); });
process.on("SIGINT", () => stop()); process.on("SIGTERM", () => stop());
