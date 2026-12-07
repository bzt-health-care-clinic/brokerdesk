// CI-only readiness gate. No download, installation, OCR recognition or app writes.
import {readFileSync,createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,resolve,win32} from 'node:path';
import {fileURLToPath} from 'node:url';

export const CI_PYTHON_VERSION=Object.freeze([3,12,16]);
const root=fileURLToPath(new URL('../',import.meta.url));
const run=promisify(execFile);
export class CiOcrError extends Error {
  constructor(code){super(code);this.code=code;}
}
const fail=code=>{throw new CiOcrError(code);};
const canonical=name=>name.toLowerCase().replace(/[-_.]+/g,'-');

export function readContract({lock=readFileSync(join(root,'tests/ocr/requirements-windows.lock'),'utf8'),worker=readFileSync(join(root,'local-server/rapidocr-worker.py'),'utf8')}={}){
  const packages={};
  for(const line of lock.trim().split(/\r?\n/)){
    const match=/^([-A-Za-z0-9_.]+)==([0-9][0-9A-Za-z.]*) --hash=sha256:([0-9a-f]{64})$/.exec(line);
    if(!match||packages[canonical(match[1])])fail('CI_OCR_CONTRACT_INVALID');
    packages[canonical(match[1])]=match[2];
  }
  const models=[...worker.matchAll(/"(Det|Rec|Cls)": \("([A-Za-z0-9_.-]+)", "([0-9a-f]{64})"\)/g)].map(([,stage,name,sha256])=>({stage,file:name+'.onnx',sha256}));
  if(Object.keys(packages).length!==21||!packages.rapidocr||!packages.onnxruntime||models.length!==3||new Set(models.map(m=>m.stage)).size!==3)fail('CI_OCR_CONTRACT_INVALID');
  return{packages,models};
}

export function checkedConfiguration(env,platform){
  if(platform!=='win32'||env.GITHUB_ACTIONS!=='true'||env.RUNNER_OS!=='Windows')fail('CI_OCR_WINDOWS_RUNNER_REQUIRED');
  if(env.BROKERDESK_LOCAL_OCR_PROVIDER!=='rapidocr_onnx')fail('CI_OCR_PROVIDER_REQUIRED');
  const python=env.BROKERDESK_RAPIDOCR_PYTHON,models=env.BROKERDESK_RAPIDOCR_MODELS;
  if(!python||!models)fail('CI_OCR_CONFIGURATION_REQUIRED');
  if(![python,models].every(p=>win32.isAbsolute(p)&&/^[A-Za-z]:[\\/]/.test(p)))fail('CI_OCR_LOCAL_PATH_REQUIRED');
  return{python,models};
}

export async function digestModel(file){
  const info=await stat(file);
  if(!info.isFile()||info.size<=0||info.size>128*1024*1024)fail('CI_OCR_MODEL_UNAVAILABLE');
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
}

const metadataCode='import sys,struct,json,importlib.metadata as m; names=json.loads(sys.argv[1]); print(json.dumps({"python":list(sys.version_info[:3]),"bits":struct.calcsize("P")*8,"implementation":sys.implementation.name,"packages":{k:m.version(k) for k in names}}))';
async function execute(python,args,env){
  try{return await run(python,args,{cwd:root,env,windowsHide:true,timeout:30000,maxBuffer:65536});}
  catch{fail('CI_OCR_EXECUTION_UNAVAILABLE');}
}
function parsed(stdout){try{return JSON.parse(stdout);}catch{fail('CI_OCR_METADATA_UNREADABLE');}}

export async function verifyCiOcr({env=process.env,platform=process.platform,contract=readContract(),executeRuntime=execute,digestFile=digestModel}={}){
  const config=checkedConfiguration(env,platform);
  const call=async args=>{try{return await executeRuntime(config.python,args,env);}catch{fail('CI_OCR_EXECUTION_UNAVAILABLE');}};
  const metadata=parsed((await call(['-c',metadataCode,JSON.stringify(Object.keys(contract.packages))])).stdout);
  if(metadata.implementation!=='cpython'||metadata.bits!==64||JSON.stringify(metadata.python)!==JSON.stringify(CI_PYTHON_VERSION)||Object.entries(contract.packages).some(([name,version])=>metadata.packages?.[name]!==version))fail('CI_OCR_RUNTIME_MISMATCH');
  for(const model of contract.models){
    let actual;try{actual=await digestFile(join(config.models,model.file));}catch{fail('CI_OCR_MODEL_UNAVAILABLE');}
    if(actual!==model.sha256)fail('CI_OCR_MODEL_HASH_MISMATCH');
  }
  const health=parsed((await call([join(root,'local-server/rapidocr-worker.py'),'--models',config.models,'--health'])).stdout);
  if(health.provider!=='rapidocr_onnx'||health.version!==contract.packages.rapidocr||health.runtimeVersion!==contract.packages.onnxruntime||health.modelLoaded!==true||health.device!=='CPU'||health.language!=='en')fail('CI_OCR_HEALTH_MISMATCH');
  return{state:'READY',provider:'rapidocr_onnx',packages:Object.keys(contract.packages).length,models:contract.models.length,engineVersion:health.version,runtimeVersion:health.runtimeVersion,pythonVersion:CI_PYTHON_VERSION.join('.'),ocrPerformed:false};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{console.log(JSON.stringify(await verifyCiOcr()));}
  catch(error){console.error(JSON.stringify({state:'BLOCKED',code:error instanceof CiOcrError?error.code:'CI_OCR_PREFLIGHT_FAILED'}));process.exitCode=1;}
}
