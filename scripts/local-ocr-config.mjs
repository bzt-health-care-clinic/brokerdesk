import { readFileSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, dirname, basename, resolve } from "node:path";

const explicitKeys = [
  "BROKERDESK_LOCAL_OCR_PROVIDER", "BROKERDESK_RAPIDOCR_PYTHON", "BROKERDESK_RAPIDOCR_MODELS",
  "BROKERDESK_TESSERACT_EXE", "TESSDATA_PREFIX",
];

/** BrokerDesk-only settings. Process/project overrides always take precedence. */
export function userLocalOcrDefaults(env = process.env, {
  platform = process.platform, read = path => readFileSync(path, "utf8"), warn = console.warn,
} = {}) {
  if (platform !== "win32" || !env.LOCALAPPDATA || !isAbsolute(env.LOCALAPPDATA) ||
      explicitKeys.some(key => env[key] !== undefined)) return {};
  let source;
  try { source = read(join(env.LOCALAPPDATA, "BrokerDesk", "ocr.json")); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    warn("BrokerDesk local OCR settings could not be read. Manual review remains available.");
    return { BROKERDESK_LOCAL_OCR_PROVIDER: "none" };
  }
  try {
    const settings = JSON.parse(source.replace(/^\uFEFF/, ""));
    if (settings.version !== 1) throw Error("Unsupported settings");
    if (settings.provider === "none") return { BROKERDESK_LOCAL_OCR_PROVIDER: "none" };
    if (settings.provider !== "rapidocr_onnx" || typeof settings.python !== "string" ||
        typeof settings.models !== "string" || !isAbsolute(settings.python) || !isAbsolute(settings.models))
      throw Error("Invalid local OCR settings");
    return {
      BROKERDESK_LOCAL_OCR_PROVIDER: "rapidocr_onnx",
      BROKERDESK_RAPIDOCR_PYTHON: settings.python,
      BROKERDESK_RAPIDOCR_MODELS: settings.models,
    };
  } catch {
    warn("BrokerDesk local OCR settings are invalid. Manual review remains available.");
    return { BROKERDESK_LOCAL_OCR_PROVIDER: "none" };
  }
}


const execute = promisify(execFile);
async function signedBundledPython(python) {
  const shell=join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  const command='$s=Get-AuthenticodeSignature -LiteralPath $env:BROKERDESK_OCR_PREFLIGHT; [pscustomobject]@{valid=($s.Status -eq "Valid");subject=$s.SignerCertificate.Subject}|ConvertTo-Json -Compress';
  const result=await execute(shell,['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:10000,maxBuffer:4096,env:{...process.env,PSModulePath:join(dirname(shell),"Modules"),BROKERDESK_OCR_PREFLIGHT:python}});
  const signature=JSON.parse(result.stdout);
  return signature.valid===true&&/(?:^|,\s*)O="?OpenAI OpCo, LLC"?(?:,|$)/.test(signature.subject||'');
}
async function compatibleRuntime(python,{env,expectedVersion,models}) {
  const flags={windowsHide:true,timeout:30000,maxBuffer:16384,env};
  const metadata=await execute(python,['-c','import sys,struct,json;print(json.dumps({"version":".".join(map(str,sys.version_info[:3])),"bits":struct.calcsize("P")*8,"implementation":sys.implementation.name}))'],flags);
  const info=JSON.parse(metadata.stdout);
  if(info.version!==expectedVersion||info.bits!==64||info.implementation!=='cpython')return false;
  const worker=fileURLToPath(new URL('../local-server/rapidocr-worker.py',import.meta.url));
  const response=await execute(python,[worker,'--models',models,'--health'],flags),health=JSON.parse(response.stdout);
  return health.provider==='rapidocr_onnx'&&health.version==='3.10.0'&&health.runtimeVersion==='1.32.0'&&health.modelLoaded===true;
}
/** Repair only our known venv's missing base after a Codex update. Never retry a denied or failing existing runtime. */
export async function resolveUserLocalOcrDefaults(env=process.env,{
  platform=process.platform,execPath=process.execPath,read=path=>readFileSync(path,'utf8'),
  isFile=path=>statSync(path,{throwIfNoEntry:false})?.isFile()===true,
  verifySignature=signedBundledPython,probe=compatibleRuntime,warn=console.warn,
}={}){
  const original=userLocalOcrDefaults(env,{platform,read,warn});
  if(original.BROKERDESK_LOCAL_OCR_PROVIDER!=='rapidocr_onnx')return original;
  const install=join(env.LOCALAPPDATA,'BrokerDeskTools','rapidocr-3.10.0'),venv=join(install,'venv');
  const same=(a,b)=>resolve(a).toLowerCase()===resolve(b).toLowerCase();
  if(!same(original.BROKERDESK_RAPIDOCR_PYTHON,join(venv,'Scripts','python.exe'))||!same(original.BROKERDESK_RAPIDOCR_MODELS,join(install,'models')))return original;
  try{
    const cfg=read(join(venv,'pyvenv.cfg')),home=cfg.match(/^home = (.+)$/m)?.[1]?.trim(),version=cfg.match(/^version = (.+)$/m)?.[1]?.trim();
    // A present base can be blocked or otherwise broken: keep its ordinary OFFLINE path.
    if(!home||!isAbsolute(home)||isFile(join(home,'python.exe')))return original;
    if(version!=='3.12.16'||env.PYTHONPATH)throw Error('Incompatible environment');
    const dependencies=dirname(dirname(dirname(execPath))),runtime=dirname(dependencies);
    if(!same(dirname(runtime),join(env.ProgramFiles||'C:\\Program Files','WindowsApps'))||!/^OpenAI\.CodexPrimaryRuntime\.v[^\\/]+_x64__3k8sg7r9htsxt$/.test(basename(runtime)))throw Error('No approved bundled runtime');
    const python=join(dependencies,'python','python.exe'),packages=join(venv,'Lib','site-packages');
    if(!isFile(original.BROKERDESK_RAPIDOCR_PYTHON)||!isFile(python)||!isFile(join(packages,'rapidocr','__init__.py'))||!await verifySignature(python))throw Error('Approved runtime unavailable');
    const result={...original,BROKERDESK_RAPIDOCR_PYTHON:python,PYTHONPATH:packages,PYTHONNOUSERSITE:'1',PYTHONDONTWRITEBYTECODE:'1',PYTHONUTF8:'1'};
    if(!await probe(python,{env:{...env,...result},expectedVersion:version,models:original.BROKERDESK_RAPIDOCR_MODELS}))throw Error('Incompatible OCR runtime');
    warn('BrokerDesk OCR: using the compatible signed current runtime with existing pinned local dependencies; user configuration unchanged.');
    return result;
  }catch{
    warn('BrokerDesk OCR runtime preflight unavailable or incompatible. Manual review remains available.');
    return original;
  }
}
