// Internal read-only service. No HTTP route and no production trust issuance.
// This entry imports only plain JS so existing Node 24 launch commands work.
import {openSync,closeSync,readSync,fstatSync,statSync,lstatSync,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {inside,safeId} from './paths.mjs';

const DEFAULTS=Object.freeze({maxBytes:50*1024*1024,maxPages:100,maxPixels:16000000,timeoutMs:60000});
const observation=s=>JSON.stringify([s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs]);
const fail=(code,cause)=>Object.assign(new Error(code,cause?{cause}:undefined),{code});
let inFlight=0;
// Additional foreground wait after task failure. An unconfirmed exit then stays
// quarantined in the background, retaining its descriptor and capacity.
const CLEANUP_GRACE_MS = 1000;
const pendingCleanup = new Set();
function recordCleanupError(primary, error) {
  primary.cleanupError ??= error;
  (primary.cleanupErrors ??= []).push(error);
}
function limitsFor(options){
  if(!options||typeof options!=='object'||Object.keys(options).some(k=>!Object.hasOwn(DEFAULTS,k)))throw fail('EXTRACTION_INVALID_LIMITS');
  const limits={...DEFAULTS,...options};
  for(const key of Object.keys(DEFAULTS))if(!Number.isSafeInteger(limits[key])||limits[key]<1||limits[key]>DEFAULTS[key])throw fail('EXTRACTION_INVALID_LIMITS');
  return limits;
}
// Windows native renderer lifetime is process-scoped, not the lifetime of the last
// short-lived Worker. Keep an independently loaded host reference through drain.
// Worker JS handles remain isolate-local. This does not reduce the two-job limit.
let hostNativeRuntime;
async function retainHostNativeRuntime(){
  if(process.platform!=='win32')return;
  hostNativeRuntime??=import('@napi-rs/canvas').catch(cause=>{throw fail('EXTRACTION_DEPENDENCY_UNAVAILABLE',cause);});
  await hostNativeRuntime;
}
async function runWorker(bytes, documentId, limits, lifecycle) {
  await retainHostNativeRuntime();
  const worker = new Worker(new URL('./saved-document-extraction-worker.mjs', import.meta.url), {
    workerData: {bytes, documentId, limits},
    execArgv: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning'],
    resourceLimits: {maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32},
  });
  lifecycle.exited = false;
  let timer, onMessage, onError, onExit, resolveExit;
  let result, hasResult = false, settled = false;
  const cleanup = {status: 'PENDING', exitCode: null, graceExpired: false};
  const exitObserved = new Promise(resolve => { resolveExit = resolve; });
  const removeListeners = () => {
    worker.removeListener('message', onMessage);
    worker.removeListener('error', onError);
    worker.removeListener('exit', onExit);
  };
  try {
    return await new Promise((resolve, reject) => {
      const rejectTask = error => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      // The task deadline includes waiting for natural exit after a valid reply.
      timer = setTimeout(() => rejectTask(fail('EXTRACTION_TIMEOUT')), limits.timeoutMs);
      onMessage = message => {
        if (settled) return;
        if (!message || typeof message !== 'object' || Array.isArray(message) || hasResult) {
          rejectTask(fail('EXTRACTION_WORKER_RESULT_INVALID'));
          return;
        }
        if (message.error !== undefined) {
          rejectTask(typeof message.error === 'string' && message.error
            ? fail(message.error) : fail('EXTRACTION_WORKER_RESULT_INVALID'));
          return;
        }
        const value = message.result;
        if (!value || typeof value !== 'object' || Array.isArray(value) ||
            value.schema_version !== 1 || value.physical_document_id !== documentId ||
            value.business_evidence_eligible !== false || value.execution_authorized !== false ||
            typeof value.extraction_input_sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/.test(value.extraction_input_sha256)) {
          rejectTask(fail('EXTRACTION_WORKER_RESULT_INVALID'));
          return;
        }
        result = value;
        hasResult = true;
      };
      onError = cause => rejectTask(fail('EXTRACTION_WORKER_FAILED', cause));
      onExit = code => {
        if (lifecycle.exited) return;
        lifecycle.exited = true;
        cleanup.status = 'EXITED';
        cleanup.exitCode = code;
        pendingCleanup.delete(worker);
        removeListeners();
        resolveExit();
        lifecycle.onExit();
        if (settled) return;
        if (code === 0 && hasResult) {
          settled = true;
          resolve(result);
        } else rejectTask(fail('EXTRACTION_WORKER_EXIT'));
      };
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.once('exit', onExit);
    });
  } catch (error) {
    clearTimeout(timer);
    if (!lifecycle.exited) {
      error.workerCleanup = cleanup;
      pendingCleanup.add(worker);
      const stopFailed = new Promise(resolve => {
        const failed = cause => { recordCleanupError(error, cause); resolve(); };
        try { Promise.resolve(worker.terminate()).catch(failed); }
        catch (cause) { failed(cause); }
      });
      let cleanupTimer;
      const graceExpired = new Promise(resolve => {
        cleanupTimer = setTimeout(() => {
          cleanup.graceExpired = true;
          recordCleanupError(error, fail('EXTRACTION_WORKER_CLEANUP_TIMEOUT'));
          resolve();
        }, CLEANUP_GRACE_MS);
      });
      try { await Promise.race([exitObserved, stopFailed, graceExpired]); }
      finally { clearTimeout(cleanupTimer); }
      // Failure/expiry returns the primary error. If exit is still unconfirmed,
      // listeners and owned resources remain until exit, and new work is refused.
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (lifecycle.exited) removeListeners();
  }
}

export async function extractSavedDocument(repo,caseId,documentId,options={}){
  const limits=limitsFor(options);
  if(Number(process.versions.node.split('.')[0])<24)throw fail('EXTRACTION_NODE_VERSION');
  try{safeId(caseId);safeId(documentId);}catch{throw fail('EXTRACTION_INVALID_ID');}
  if(pendingCleanup.size)throw fail('EXTRACTION_CLEANUP_PENDING');
  if(inFlight>=2)throw fail('EXTRACTION_BUSY');
  inFlight++;
  let fd, primaryError, releaseRequested = false, releaseAttempted = false;
  const lifecycle = {exited: true, onExit: releaseResources};
  const resourceCleanup = {descriptorStatus: 'NOT_OPEN', capacityRetained: true};
  function releaseResources() {
    if (!releaseRequested || !lifecycle.exited || releaseAttempted) return;
    releaseAttempted = true;
    try {
      if (fd !== undefined) {
        closeSync(fd);
        resourceCleanup.descriptorStatus = 'CLOSED';
      }
    } catch (cause) {
      // A close error does not establish whether the OS already closed the
      // descriptor. Never retry its number. Quarantine this scheduler instance.
      resourceCleanup.descriptorStatus = 'UNKNOWN';
      pendingCleanup.add(lifecycle);
      const error = primaryError ?? fail('EXTRACTION_CLEANUP_FAILED', cause);
      recordCleanupError(error, cause);
      error.resourceCleanup = resourceCleanup;
      if (!primaryError) throw error;
      return;
    }
    resourceCleanup.capacityRetained = false;
    inFlight--;
  }
  try{
    const saved=repo.documentPath(documentId);
    if(!saved||saved.row.case_id!==caseId||!repo.getCase(caseId))throw fail('EXTRACTION_DOCUMENT_NOT_FOUND');
    if(saved.row.mime_type!=='application/pdf')throw fail('EXTRACTION_UNSUPPORTED_TYPE');
    const root=realpathSync(repo.paths.documents),path=realpathSync(saved.path);
    if(!inside(root,path)||path===root||lstatSync(saved.path).isSymbolicLink())throw fail('EXTRACTION_PATH_INVALID');
    fd=openSync(path,'r');
    resourceCleanup.descriptorStatus = 'OPEN';
    const before=fstatSync(fd);
    if(!before.isFile())throw fail('EXTRACTION_NOT_REGULAR_FILE');
    if(before.size<1||before.size>limits.maxBytes)throw fail('EXTRACTION_SIZE_LIMIT');
    const bytes=Buffer.alloc(before.size);
    let offset=0;
    while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)throw fail('EXTRACTION_VERSION_CHANGED');offset+=n;}
    if(readSync(fd,Buffer.alloc(1),0,1,null)||observation(before)!==observation(fstatSync(fd)))throw fail('EXTRACTION_VERSION_CHANGED');
    const capturedHash=createHash('sha256').update(bytes).digest('hex');
    const persisted=JSON.parse(saved.row.record_json);
    const result=await runWorker(bytes,documentId,limits,lifecycle);
    let stable=false;
    try{
      const after=repo.getDocument(documentId);
      stable=after&&repo.getCase(caseId)&&JSON.stringify(after)===JSON.stringify(saved.row)&&realpathSync(saved.path)===path&&
        observation(before)===observation(fstatSync(fd))&&observation(before)===observation(statSync(path));
    }catch{throw fail('EXTRACTION_VERSION_UNKNOWN');}
    if(!stable)throw fail('EXTRACTION_VERSION_CHANGED');
    if(result.extraction_input_sha256!==capturedHash)throw fail('EXTRACTION_INPUT_MISMATCH');
    return {...result,captured_file_sha256:capturedHash,persisted_upload_sha256:persisted.sourceHash??null,
      upload_baseline_status:!persisted.sourceHash?'MISSING':persisted.sourceHash===capturedHash?'MATCH':'MISMATCH'};
  }catch(error){
    primaryError = error?.code?.startsWith('EXTRACTION_') ? error : fail('EXTRACTION_INPUT_UNAVAILABLE', error);
    throw primaryError;
  } finally {
    releaseRequested = true;
    releaseResources();
  }
}

// Trusted internal immutable-buffer parsing only. No path, persistence or trust issuance.
// Shares the original worker, limits, process-wide admission and exit quarantine.
export async function extractImmutablePdfBytes(bytes,documentId,options={}){
  const limits=limitsFor(options);
  if(Number(process.versions.node.split('.')[0])<24)throw fail('EXTRACTION_NODE_VERSION');
  try{safeId(documentId);}catch{throw fail('EXTRACTION_INVALID_ID');}
  if(!(bytes instanceof Uint8Array)||bytes.byteLength<1||bytes.byteLength>limits.maxBytes)throw fail('EXTRACTION_SIZE_LIMIT');
  if(pendingCleanup.size)throw fail('EXTRACTION_CLEANUP_PENDING');
  if(inFlight>=2)throw fail('EXTRACTION_BUSY');
  const input=Buffer.from(bytes),inputHash=createHash('sha256').update(input).digest('hex');
  inFlight++;
  let releaseRequested=false,released=false;
  const lifecycle={exited:true,onExit:release};
  function release(){if(releaseRequested&&lifecycle.exited&&!released){released=true;inFlight--;}}
  try{
    const result=await runWorker(input,documentId,limits,lifecycle);
    if(result.extraction_input_sha256!==inputHash)throw fail('EXTRACTION_INPUT_MISMATCH');
    return result;
  }finally{releaseRequested=true;release();}
}
