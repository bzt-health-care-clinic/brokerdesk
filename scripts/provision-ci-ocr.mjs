// GitHub-hosted Windows CI only. Never used by normal BrokerDesk startup.
import {readFileSync,writeFileSync} from 'node:fs';
import {mkdtemp,mkdir,unlink,open} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,resolve,win32} from 'node:path';
import {fileURLToPath} from 'node:url';
import {pipeline} from 'node:stream/promises';
import {Readable,Transform} from 'node:stream';
import {readContract,verifyCiOcr} from './verify-ci-ocr.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),run=promisify(execFile);
export const sources=JSON.parse(readFileSync(new URL('./ci-ocr-sources.json',import.meta.url),'utf8'));
const fail=code=>{throw Object.assign(new Error(code),{code});};
const canonical=name=>name.toLowerCase().replace(/[-_.]+/g,'-');
export function requireHostedWindows(env=process.env,platform=process.platform,event){
 const repository='bzt-health-care-clinic/brokerdesk';
 if(platform!=='win32'||env.GITHUB_ACTIONS!=='true'||env.RUNNER_OS!=='Windows'||env.RUNNER_ENVIRONMENT!=='github-hosted'||env.GITHUB_REPOSITORY!==repository)fail('CI_OCR_HOSTED_SCOPE_REQUIRED');
 let approved=false;
 if(['push','workflow_dispatch'].includes(env.GITHUB_EVENT_NAME))approved=/^refs\/heads\/ci\/brokerdesk-ocr-[A-Za-z0-9_-]+$/.test(env.GITHUB_REF??'');
 if(env.GITHUB_EVENT_NAME==='pull_request'){
  let payload=event;try{payload??=JSON.parse(readFileSync(env.GITHUB_EVENT_PATH,'utf8'));}catch{fail('CI_OCR_HOSTED_SCOPE_REQUIRED');}
  const pr=payload?.pull_request;
  approved=pr?.head?.repo?.full_name===repository&&pr?.base?.repo?.full_name===repository&&pr.base.ref==='main'&&/^ci\/brokerdesk-ocr-[A-Za-z0-9_-]+$/.test(pr.head.ref??'')&&env.GITHUB_HEAD_REF===pr.head.ref&&env.GITHUB_BASE_REF===pr.base.ref&&/^refs\/pull\/[1-9][0-9]*\/merge$/.test(env.GITHUB_REF??'');
 }
 if(!approved)fail('CI_OCR_HOSTED_SCOPE_REQUIRED');
 if(!env.RUNNER_TEMP||!win32.isAbsolute(env.RUNNER_TEMP)||!env.GITHUB_ENV||!env.GH_TOKEN)fail('CI_OCR_HOSTED_INPUTS_REQUIRED');
}
export function validateSources(input=sources,contract=readContract()){
 const py=input.python;
 if(py.version!=='3.12.16'||py.publisher!=='astral-sh/python-build-standalone'||py.release!=='20261201'||py.sourceCommit!=='f629dd15aab2fc16cfaf0ac089b620702e08d379'||py.sha256!=='67d952ecde2c1e0b8d1ccc2912944e44399a7b6d67e5d23184d63c8ae6e8f4fa'||py.file!=='cpython-3.12.16+20261201-x86_64-pc-windows-msvc-install_only.tar.gz'||py.url!==`https://github.com/${py.publisher}/releases/download/${py.release}/${encodeURIComponent(py.file)}`)fail('CI_OCR_PYTHON_SOURCE_INVALID');
 if(input.wheels.length!==21||new Set(input.wheels.map(w=>canonical(w.name))).size!==21)fail('CI_OCR_WHEEL_SOURCE_INVALID');
 const lock=readFileSync(join(root,'tests/ocr/requirements-windows.lock'),'utf8');
 for(const w of input.wheels){if(contract.packages[canonical(w.name)]!==w.version||!lock.includes(`${w.name}==${w.version} --hash=sha256:${w.sha256}`)||!w.file.endsWith('.whl')||new URL(w.url).hostname!=='files.pythonhosted.org'||new URL(w.url).protocol!=='https:'||decodeURIComponent(new URL(w.url).pathname.split('/').at(-1))!==w.file)fail('CI_OCR_WHEEL_SOURCE_INVALID');}
 if(input.models.length!==3)fail('CI_OCR_MODEL_SOURCE_INVALID');
 for(const m of contract.models){const candidate=input.models.find(x=>x.file===m.file);if(!candidate||candidate.sha256!==m.sha256||!candidate.url.startsWith('https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/')||!candidate.url.endsWith('/'+m.file))fail('CI_OCR_MODEL_SOURCE_INVALID');}
 return true;
}
export async function downloadVerified(asset,destination,{fetchImpl=fetch}={}){
 const response=await fetchImpl(asset.url,{signal:AbortSignal.timeout(600000)});
 if(!response.ok||!response.body)fail('CI_OCR_DOWNLOAD_UNAVAILABLE');
 const hash=createHash('sha256');let size=0;
 const meter=new Transform({transform(chunk,_encoding,done){size+=chunk.length;if(size>512*1024*1024){done(new Error('CI_OCR_ARTIFACT_TOO_LARGE'));return;}hash.update(chunk);done(null,chunk);}});
 const output=await open(destination,'wx');
 try{await pipeline(Readable.fromWeb(response.body),meter,output.createWriteStream());if(size===0||hash.digest('hex')!==asset.sha256)fail('CI_OCR_ARTIFACT_HASH_MISMATCH');}
 catch(error){await unlink(destination).catch(()=>{});throw error;}
 return size;
}
async function command(file,args,env){try{return await run(file,args,{cwd:root,env,windowsHide:true,timeout:600000,maxBuffer:64*1024*1024});}catch{fail('CI_OCR_PROVISION_COMMAND_FAILED');}}
export async function provisionCiOcr(){
 requireHostedWindows();validateSources();
 const owned=await mkdtemp(join(process.env.RUNNER_TEMP,'brokerdesk-ocr-')),wheelhouse=join(owned,'wheels'),models=join(owned,'models');await mkdir(wheelhouse);await mkdir(models);
 console.log(JSON.stringify({stage:'DOWNLOAD_PINNED_PYTHON'}));
 const archive=join(owned,sources.python.file);await downloadVerified(sources.python,archive);
 console.log(JSON.stringify({stage:'VERIFY_PUBLISHER_ATTESTATION'}));
 const verified=await command('gh',['attestation','verify',archive,'--repo',sources.python.publisher,'--signer-workflow',sources.python.publisher+'/.github/workflows/release.yml','--signer-digest',sources.python.sourceCommit,'--source-digest',sources.python.sourceCommit,'--format','json'],process.env);
 let attestations;try{attestations=JSON.parse(verified.stdout);}catch{fail('CI_OCR_ATTESTATION_INVALID');}if(!Array.isArray(attestations)||!attestations.length)fail('CI_OCR_ATTESTATION_INVALID');
 await command('tar',['-xzf',archive,'-C',owned],process.env);
 const python=join(owned,'python','python.exe'),env={...process.env,PYTHONNOUSERSITE:'1',PYTHONUTF8:'1',PIP_CONFIG_FILE:'NUL',PIP_DISABLE_PIP_VERSION_CHECK:'1',PIP_NO_INPUT:'1',BROKERDESK_LOCAL_OCR_PROVIDER:'rapidocr_onnx',BROKERDESK_RAPIDOCR_PYTHON:python,BROKERDESK_RAPIDOCR_MODELS:models};delete env.PYTHONHOME;delete env.PYTHONPATH;
 console.log(JSON.stringify({stage:'CHECK_EXACT_RUNTIME'}));
 const metadata=await command(python,['-I','-c','import sys,struct,json;print(json.dumps([sys.implementation.name,list(sys.version_info[:3]),struct.calcsize("P")*8]))'],env);
 let actual;try{actual=JSON.parse(metadata.stdout);}catch{};if(JSON.stringify(actual)!==JSON.stringify(['cpython',[3,12,16],64]))fail('CI_OCR_RUNTIME_MISMATCH');
 for(const wheel of sources.wheels){console.log(JSON.stringify({stage:'DOWNLOAD_PINNED_WHEEL',name:wheel.name,version:wheel.version}));await downloadVerified(wheel,join(wheelhouse,wheel.file));}
 console.log(JSON.stringify({stage:'INSTALL_OFFLINE_HASH_LOCK'}));
 await command(python,['-I','-m','pip','install','--no-index','--find-links',wheelhouse,'--only-binary=:all:','--no-deps','--require-hashes','-r',join(root,'tests/ocr/requirements-windows.lock')],env);
 for(const model of sources.models){console.log(JSON.stringify({stage:'DOWNLOAD_PINNED_MODEL',file:model.file}));await downloadVerified(model,join(models,model.file));}
 console.log(JSON.stringify({stage:'CHECK_PINNED_WORKER_HEALTH'}));
 const readiness=await verifyCiOcr({env});
 const evidence={state:'READY',publisher:sources.python.publisher,release:sources.python.release,sourceCommit:sources.python.sourceCommit,pythonArchive:sources.python.file,pythonSha256:sources.python.sha256,attestationVerified:true,...readiness,artifactHashesVerified:1+sources.wheels.length+sources.models.length,recognitionPerformed:false};
 writeFileSync(join(process.env.RUNNER_TEMP,`brokerdesk-ocr-provisioning-${process.env.GITHUB_JOB}.json`),JSON.stringify(evidence,null,2)+'\n');
 for(const [key,value]of Object.entries({BROKERDESK_LOCAL_OCR_PROVIDER:'rapidocr_onnx',BROKERDESK_RAPIDOCR_PYTHON:python,BROKERDESK_RAPIDOCR_MODELS:models,PYTHONNOUSERSITE:'1',PYTHONUTF8:'1'})){if(/[\r\n]/.test(value))fail('CI_OCR_ENV_INVALID');writeFileSync(process.env.GITHUB_ENV,`${key}=${value}\n`,{flag:'a'});}
 console.log(JSON.stringify(evidence));return evidence;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))provisionCiOcr().catch(error=>{console.error(JSON.stringify({state:'BLOCKED',code:/^CI_OCR_/.test(error.code??'')?error.code:'CI_OCR_PROVISION_FAILED'}));process.exitCode=1;});