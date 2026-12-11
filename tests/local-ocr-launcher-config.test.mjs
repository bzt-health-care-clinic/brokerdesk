import test from "node:test";
import assert from "node:assert/strict";
import { resolve, join } from "node:path";
import { userLocalOcrDefaults } from "../scripts/local-ocr-config.mjs";

const env={LOCALAPPDATA:resolve("synthetic-user")};
const settings={version:1,provider:"rapidocr_onnx",python:resolve("synthetic-tools/python.exe"),models:resolve("synthetic-tools/models")};
const options={platform:"win32",read:()=>JSON.stringify(settings),warn:()=>{}};

test("per-user config supplies only three BrokerDesk OCR values at cold start",()=>{
 let seen;
 const result=userLocalOcrDefaults(env,{...options,read:path=>{seen=path;return JSON.stringify({...settings,PATH:"not forwarded",BROKERDESK_DATA_DIR:"not forwarded"});}});
 assert.equal(seen,join(env.LOCALAPPDATA,"BrokerDesk","ocr.json"));
 assert.deepEqual(result,{BROKERDESK_LOCAL_OCR_PROVIDER:"rapidocr_onnx",BROKERDESK_RAPIDOCR_PYTHON:settings.python,BROKERDESK_RAPIDOCR_MODELS:settings.models});
 assert.deepEqual(env,{LOCALAPPDATA:resolve("synthetic-user")});
});
test("explicit process or loaded project OCR values are preserved",()=>{
 for(const key of ["BROKERDESK_LOCAL_OCR_PROVIDER","BROKERDESK_RAPIDOCR_PYTHON","BROKERDESK_RAPIDOCR_MODELS","BROKERDESK_TESSERACT_EXE","TESSDATA_PREFIX"])
  assert.deepEqual(userLocalOcrDefaults({...env,[key]:"explicit"},{...options,read:()=>{throw Error("should not read");}}),{});
});
test("missing settings or non-Windows platform leaves existing startup defaults",()=>{
 assert.deepEqual(userLocalOcrDefaults(env,{...options,read:()=>{throw Object.assign(Error(),{code:"ENOENT"});}}),{});
 assert.deepEqual(userLocalOcrDefaults(env,{...options,platform:"linux"}),{});
});
test("disabled, unreadable, malformed and incomplete settings keep manual fallback",()=>{
 for(const text of ['{"version":1,"provider":"none"}','not json',JSON.stringify({...settings,python:"relative"}),JSON.stringify({...settings,version:2})])
  assert.deepEqual(userLocalOcrDefaults(env,{...options,read:()=>text}),{BROKERDESK_LOCAL_OCR_PROVIDER:"none"});
 assert.deepEqual(userLocalOcrDefaults(env,{...options,read:()=>{throw Object.assign(Error(),{code:"EACCES"});}}),{BROKERDESK_LOCAL_OCR_PROVIDER:"none"});
});

// Compatibility recovery is limited to our approved venv with a verifiably missing base.
import {dirname} from 'node:path';
import {resolveUserLocalOcrDefaults} from '../scripts/local-ocr-config.mjs';
function recovery(overrides={}){
 const environment={LOCALAPPDATA:resolve('synthetic-user'),ProgramFiles:'C:\\Program Files'};
 const install=join(environment.LOCALAPPDATA,'BrokerDeskTools','rapidocr-3.10.0');
 const settings={version:1,provider:'rapidocr_onnx',python:join(install,'venv','Scripts','python.exe'),models:join(install,'models')};
 const original={BROKERDESK_LOCAL_OCR_PROVIDER:'rapidocr_onnx',BROKERDESK_RAPIDOCR_PYTHON:settings.python,BROKERDESK_RAPIDOCR_MODELS:settings.models};
 const execPath='C:\\Program Files\\WindowsApps\\OpenAI.CodexPrimaryRuntime.vsynthetic_1_x64__3k8sg7r9htsxt\\dependencies\\node\\bin\\node.exe';
 let verified=0,probed=0;const warnings=[];
 const opts={platform:'win32',execPath,read:p=>p.endsWith('ocr.json')?JSON.stringify(settings):'home = C:\\retired-base\nversion = 3.12.16\n',isFile:p=>!p.startsWith('C:\\retired-base'),verifySignature:async()=>{verified++;return true;},probe:async()=>{probed++;return true;},warn:m=>warnings.push(m),...overrides};
 return{environment,settings,original,opts,warnings,get verified(){return verified;},get probed(){return probed;}};
}
test('missing approved OCR base resolves current signed compatible interpreter and process-local packages only',async()=>{
 const f=recovery(),before={...f.environment},result=await resolveUserLocalOcrDefaults(f.environment,f.opts);
 assert.notEqual(result.BROKERDESK_RAPIDOCR_PYTHON,f.settings.python);assert(result.BROKERDESK_RAPIDOCR_PYTHON.endsWith('dependencies\\python\\python.exe'));
 assert.equal(result.PYTHONPATH,join(dirname(dirname(f.settings.python)),'Lib','site-packages'));assert.equal(result.BROKERDESK_RAPIDOCR_MODELS,f.settings.models);assert.equal(result.PYTHONNOUSERSITE,'1');assert.equal(result.PYTHONDONTWRITEBYTECODE,'1');assert.equal(f.verified,1);assert.equal(f.probed,1);assert.deepEqual(f.environment,before);
});
test('present OCR base never switches interpreter after execution/policy failure',async()=>{
 const f=recovery({isFile:()=>true,verifySignature:async()=>assert.fail('no alternate interpreter')});assert.deepEqual(await resolveUserLocalOcrDefaults(f.environment,f.opts),f.original);assert.equal(f.probed,0);
});
test('recovery preserves explicit process/project OCR values and custom user runtimes',async()=>{
 const f=recovery();assert.deepEqual(await resolveUserLocalOcrDefaults({...f.environment,BROKERDESK_LOCAL_OCR_PROVIDER:'none'},f.opts),{});
 const custom={...f.settings,python:resolve('custom/python.exe')};assert.deepEqual(await resolveUserLocalOcrDefaults(f.environment,{...f.opts,read:()=>JSON.stringify(custom)}),{...f.original,BROKERDESK_RAPIDOCR_PYTHON:custom.python});assert.equal(f.verified,0);
});
for(const mode of ['missing-candidate','signature-rejected','incompatible-runtime','preflight-error','existing-pythonpath'])test('OCR recovery fails safely without configuration mutation: '+mode,async()=>{
 const f=recovery();let opts=f.opts,environment={...f.environment};
 if(mode==='missing-candidate')opts={...opts,isFile:p=>!p.startsWith('C:\\retired-base')&&!p.includes('dependencies\\python')};
 if(mode==='signature-rejected')opts={...opts,verifySignature:async()=>false};
 if(mode==='incompatible-runtime')opts={...opts,probe:async()=>false};
 if(mode==='preflight-error')opts={...opts,probe:async()=>{throw Error('ordinary unavailable runtime');}};
 if(mode==='existing-pythonpath')environment.PYTHONPATH=resolve('explicit-packages');
 const before={...environment};assert.deepEqual(await resolveUserLocalOcrDefaults(environment,opts),f.original);assert.deepEqual(environment,before);assert(f.warnings.some(m=>m.includes('Manual review')));
});
