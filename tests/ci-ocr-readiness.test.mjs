import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,basename} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import yaml from 'js-yaml';
import {CiOcrError,readContract,verifyCiOcr,digestModel} from '../scripts/verify-ci-ocr.mjs';

const contract=readContract();
function fixture(){
  const env={GITHUB_ACTIONS:'true',RUNNER_OS:'Windows',BROKERDESK_LOCAL_OCR_PROVIDER:'rapidocr_onnx',BROKERDESK_RAPIDOCR_PYTHON:'C:\\ci-fixture\\python.exe',BROKERDESK_RAPIDOCR_MODELS:'C:\\ci-fixture\\models'};
  const metadata={python:[3,12,16],bits:64,implementation:'cpython',packages:{...contract.packages}};
  const health={provider:'rapidocr_onnx',version:contract.packages.rapidocr,runtimeVersion:contract.packages.onnxruntime,modelLoaded:true,device:'CPU',language:'en'};
  const calls=[],hashed=[];
  return{env,metadata,health,calls,hashed,options:{env,platform:'win32',contract,
    executeRuntime:async(python,args)=>{calls.push({python,args});return{stdout:JSON.stringify(args[0]==='-c'?metadata:health)};},
    digestFile:async file=>{hashed.push(file);return contract.models.find(m=>m.file===basename(file)).sha256;}}};
}
const code=expected=>error=>error instanceof CiOcrError&&error.code===expected;

test('CI contract reads all 21 exact version/hash pins and the three authoritative worker model hashes',()=>{
  assert.equal(Object.keys(contract.packages).length,21);assert.equal(contract.packages.rapidocr,'3.10.0');assert.equal(contract.packages.onnxruntime,'1.32.0');
  assert.deepEqual(contract.models.map(m=>m.stage),['Det','Rec','Cls']);assert(contract.models.every(m=>m.sha256.length===64));
});
test('missing wheel integrity pin requires contract review',()=>{
  const lock=readFileSync('tests/ocr/requirements-windows.lock','utf8').replace(/ --hash=sha256:[a-f0-9]{64}/,'');
  assert.throws(()=>readContract({lock}),code('CI_OCR_CONTRACT_INVALID'));
});
test('duplicated package pin is not silently accepted',()=>{
  const lock=readFileSync('tests/ocr/requirements-windows.lock','utf8');assert.throws(()=>readContract({lock:lock.trim()+'\n'+lock.trim().split(/\r?\n/)[0]}),code('CI_OCR_CONTRACT_INVALID'));
});
test('ordinary local invocation is refused before any runtime executes',async()=>{
  const f=fixture();f.env.GITHUB_ACTIONS='';await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_WINDOWS_RUNNER_REQUIRED'));assert.equal(f.calls.length,0);
});
test('non-Windows CI is refused rather than using a different runtime',async()=>{
  const f=fixture();f.options.platform='linux';await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_WINDOWS_RUNNER_REQUIRED'));assert.equal(f.calls.length,0);
});
test('missing runner-local OCR selection stays blocked with no runtime work',async()=>{
  const f=fixture();delete f.env.BROKERDESK_RAPIDOCR_MODELS;await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_CONFIGURATION_REQUIRED'));assert.equal(f.calls.length,0);
});
test('an unselected provider never falls back to another engine',async()=>{
  const f=fixture();f.env.BROKERDESK_LOCAL_OCR_PROVIDER='none';await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_PROVIDER_REQUIRED'));assert.equal(f.calls.length,0);
});
test('relative ordinary configuration paths are refused before execution',async()=>{
  const f=fixture();f.env.BROKERDESK_RAPIDOCR_PYTHON='python.exe';await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_LOCAL_PATH_REQUIRED'));assert.equal(f.calls.length,0);
});
test('configured contract uses all pinned versions, all model hashes and actual worker health; no recognition input',async()=>{
  const f=fixture(),result=await verifyCiOcr(f.options);
  assert.deepEqual(result,{state:'READY',provider:'rapidocr_onnx',packages:21,models:3,engineVersion:'3.10.0',runtimeVersion:'1.32.0',pythonVersion:'3.12.16',ocrPerformed:false});
  assert.equal(f.hashed.length,3);assert.equal(f.calls.length,2);assert.equal(f.calls[0].python,f.env.BROKERDESK_RAPIDOCR_PYTHON);
  assert.deepEqual(JSON.parse(f.calls[0].args[2]),Object.keys(contract.packages));assert(f.calls[1].args[0].endsWith('rapidocr-worker.py'));assert(f.calls[1].args.includes('--health'));assert(!f.calls[1].args.includes('--input'));
});
test('one incompatible installed distribution blocks before engine health',async()=>{
  const f=fixture();f.metadata.packages.pillow='12.1.0';await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_RUNTIME_MISMATCH'));assert.equal(f.calls.length,1);
});
test('an unsupported Python ABI does not use the pinned wheel set',async()=>{
  const f=fixture();f.metadata.python=[3,13,0];await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_RUNTIME_MISMATCH'));assert.equal(f.calls.length,1);
});
test('a different Python 3.12 patch release is not silently accepted',async()=>{
  const f=fixture();f.metadata.python=[3,12,10];await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_RUNTIME_MISMATCH'));assert.equal(f.calls.length,1);
});
test('a missing staged model blocks before engine health',async()=>{
  const f=fixture();f.options.digestFile=async()=>{throw Object.assign(new Error('Model unavailable'),{code:'ENOENT'});};await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_MODEL_UNAVAILABLE'));assert.equal(f.calls.length,1);
});
test('a model from a different version cannot satisfy the current manifest',async()=>{
  const f=fixture();f.options.digestFile=async()=>createHash('sha256').update('ordinary different model version').digest('hex');await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_MODEL_HASH_MISMATCH'));assert.equal(f.calls.length,1);
});
test('an unavailable or timed-out configured runtime remains blocked',async()=>{
  const f=fixture();f.options.executeRuntime=async()=>{throw Object.assign(new Error('Private runtime details'),{code:'ETIMEDOUT'});};await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_EXECUTION_UNAVAILABLE'));
});
for(const [name,change]of [['unloaded model',h=>h.modelLoaded=false],['unexpected provider',h=>h.provider='none'],['different engine version',h=>h.version='3.9.0']])test('health refuses '+name,async()=>{
  const f=fixture();change(f.health);await assert.rejects(verifyCiOcr(f.options),code('CI_OCR_HEALTH_MISMATCH'));
});
test('real local file digest computes exact bytes and rejects an empty artifact',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'bd-ci-hash-')),file=join(dir,'synthetic-model.bin'),bytes=Buffer.from('SYNTHETIC MODEL HASH CHECK ONLY');
  try{writeFileSync(file,bytes);assert.equal(await digestModel(file),createHash('sha256').update(bytes).digest('hex'));writeFileSync(file,Buffer.alloc(0));await assert.rejects(digestModel(file),code('CI_OCR_MODEL_UNAVAILABLE'));}
  finally{unlinkSync(file);rmdirSync(dir);}
});
test('real CLI outside Actions emits only a blocked metadata code; no runtime is enabled',()=>{
  const result=spawnSync(process.execPath,['scripts/verify-ci-ocr.mjs'],{env:{...process.env,GITHUB_ACTIONS:''},windowsHide:true,encoding:'utf8'});
  assert.equal(result.status,1);assert.equal(result.stdout,'');assert.deepEqual(JSON.parse(result.stderr),{state:'BLOCKED',code:'CI_OCR_WINDOWS_RUNNER_REQUIRED'});
});
test('both workflow candidates accept the dedicated push branch and retain mandatory non-skipped real gates',()=>{
  for(const p of ['.github/workflows/step5b-acceptance.yml','.github/workflows/browser-acceptance-readiness.yml']){
    const text=readFileSync(p,'utf8'),workflow=yaml.load(text);assert(workflow.on.push.branches.includes('ci/brokerdesk-ocr-*'));assert(!workflow.on.push.branches.includes('main'));assert(workflow.on.workflow_dispatch!==undefined);assert.equal(workflow.permissions.contents,'read');assert(!workflow.on.pull_request_target);
    const job=p.includes('browser')?workflow.jobs.readiness:workflow.jobs['step5b-regressions'];assert.equal(job['runs-on'],'windows-2022');const gate=job.steps.find(s=>s.run?.includes('node scripts/verify-ci-ocr.mjs'));assert(gate);assert.equal(gate.if,undefined);assert.equal(gate['continue-on-error'],undefined);assert(gate.run.indexOf('node --test tests/ci-ocr-readiness.test.mjs')<gate.run.indexOf('node scripts/verify-ci-ocr.mjs')); assert(!/tesseract/i.test(text));
    if(p.includes('step5b'))assert(gate.run.indexOf('node scripts/verify-ci-ocr.mjs')<gate.run.indexOf('node --experimental-transform-types --test tests/local-rapidocr-engine-smoke.test.mjs tests/local-ocr-real-engine-app-path.test.mjs'));
    else assert(job.steps.some(s=>s.run==='node --experimental-transform-types tests/browser-acceptance.mjs'));
  }
});
