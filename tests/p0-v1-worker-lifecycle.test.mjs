import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {EventEmitter} from 'node:events';
import {Worker as NativeWorker} from 'node:worker_threads';
import {registerHooks, syncBuiltinESMExports} from 'node:module';
import {createHash} from 'node:crypto';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
import {createBlankHabCase} from '../lib/case-factories.ts';

class StubWorker extends EventEmitter {
  static plans = [];
  static instances = [];
  constructor(url, options) {
    super();
    const plan = StubWorker.plans.shift();
    assert(plan, 'every mock worker needs an explicit lifecycle plan');
    if (plan === 'constructor-error') throw Error('synthetic constructor failure');
    this.data = options.workerData;
    this.terminated = 0;
    this.exited = false;
    this.timers = new Set();
    StubWorker.instances.push(this);
    queueMicrotask(() => plan(this));
  }
  result() {
    return {schema_version: 1, physical_document_id: this.data.documentId,
      extraction_input_sha256: createHash('sha256').update(this.data.bytes).digest('hex'),
      business_evidence_eligible: false, execution_authorized: false, sources: []};
  }
  reply() { this.emit('message', {result: this.result()}); }
  finish(code) {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.emit('exit', code);
  }
  terminate() {
    this.terminated++;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.finish(1);
        resolve(this.exitCode);
      }, 5);
      this.timers.add(timer);
    });
  }
}

const serviceUrl = new URL('../local-server/saved-document-extraction.mjs', import.meta.url).href;
const stubKey = Symbol.for('brokerdesk.synthetic-worker-lifecycle');
globalThis[stubKey] = StubWorker;
const hook = registerHooks({resolve(specifier, context, next) {
  if (specifier === 'node:worker_threads' && context.parentURL === serviceUrl) {
    return {url: 'data:text/javascript,export const Worker = globalThis[Symbol.for("brokerdesk.synthetic-worker-lifecycle")];',
      shortCircuit: true};
  }
  return next(specifier, context);
}});
let stubExtract;
try { ({extractSavedDocument: stubExtract} = await import(serviceUrl)); }
finally { hook.deregister(); delete globalThis[stubKey]; }
// A separate module instance loads the real built-in Worker after removing the hook.
const {extractSavedDocument: realExtract} = await import(serviceUrl + '?native-lifecycle-verification');

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'brokerdesk-worker-lifecycle-'));
  const paths = resolveDataPaths({...process.env, BROKERDESK_DATA_DIR: root});
  const db = openDatabase(paths.database), repo = new LocalRepositories(db, paths);
  const item = createBlankHabCase();
  repo.upsertCase({case: item}, 'CREATE_CASE');
  const bytes = fs.readFileSync('tests/fixtures/p0-v1/application.pdf');
  const record = {id: 'DOC', fileName: 'synthetic.pdf', mimeType: 'application/pdf',
    size: bytes.length, documentType: 'OTHER', state: 'UPLOADED'};
  repo.saveDocument(item.case_id, record, bytes, 'synthetic.pdf');
  const firstWorker = StubWorker.instances.length;
  const open = fs.openSync, close = fs.closeSync, descriptors = new Set();
  const descriptorStats = {opened: 0, closed: 0};
  fs.openSync = function(path, ...args) {
    const fd = open.call(this, path, ...args);
    if (resolve(String(path)).toLowerCase().startsWith(root.toLowerCase())) {
      descriptors.add(fd);
      descriptorStats.opened++;
    }
    return fd;
  };
  fs.closeSync = function(fd) {
    const tracked = descriptors.has(fd);
    const value = close.call(this, fd);
    if (tracked) descriptorStats.closed++;
    descriptors.delete(fd);
    return value;
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.openSync = open; fs.closeSync = close; syncBuiltinESMExports();
    try {
      assert.equal(descriptors.size, 0, 'all captured descriptors are closed');
      assert.equal(descriptorStats.closed, descriptorStats.opened, 'one close per captured descriptor');
      assert.equal(StubWorker.plans.length, 0);
      for (const worker of StubWorker.instances.slice(firstWorker)) {
        assert.equal(worker.exited, true);
        assert.equal(worker.timers.size, 0);
        assert.equal(worker.eventNames().length, 0, 'scheduler listeners are removed');
      }
    } finally { db.close(); fs.rmSync(root, {recursive: true, force: true}); }
  });
  const run = (options = {timeoutMs: 2000}) => stubExtract(repo, item.case_id, 'DOC', options);
  const snapshot = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all().map(({name}) => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all()]));
  return {root, paths, db, repo, item, record, bytes, descriptors, descriptorStats, run, snapshot};
}

const complete = worker => { worker.reply(); worker.finish(0); };
async function reuseBothSlots(f) {
  StubWorker.plans.push(complete, complete);
  const results = await Promise.all([f.run(), f.run()]);
  assert(results.every(result => result.business_evidence_eligible === false));
  assert.equal(f.descriptors.size, 0);
}
async function failsThenReusesSlots(f, plan, code, options) {
  const index = StubWorker.instances.length;
  StubWorker.plans.push(plan);
  await assert.rejects(f.run(options), {code});
  assert.equal(f.descriptors.size, 0);
  const worker = StubWorker.instances[index];
  await reuseBothSlots(f);
  return worker;
}

// These cases use only a Worker stand-in and ordinary synthetic saved bytes.
test('success waits for both result and natural exit, without termination', async t => {
  const f = fixture(t);
  StubWorker.plans.push(worker => worker.reply());
  let settled = false;
  const task = f.run();
  task.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(setImmediate);
  const worker = StubWorker.instances.at(-1);
  assert.equal(settled, false);
  assert.equal(f.descriptors.size, 1);
  worker.finish(0);
  const result = await task;
  assert.equal(result.physical_document_id, 'DOC');
  assert.equal(worker.terminated, 0);
  await reuseBothSlots(f);
});

for (const code of [0, 3]) {
  test('exit without a result is refused at code ' + code, async t => {
    const f = fixture(t);
    const worker = await failsThenReusesSlots(f, worker => worker.finish(code), 'EXTRACTION_WORKER_EXIT');
    assert.equal(worker.terminated, 0);
  });
}

test('valid result followed by nonzero exit is refused', async t => {
  const f = fixture(t);
  const worker = await failsThenReusesSlots(f, worker => {worker.reply(); worker.finish(1);},
    'EXTRACTION_WORKER_EXIT');
  assert.equal(worker.terminated, 0);
});

const invalidReplies = {
  'empty message': () => null,
  'empty result': () => ({result: null}),
  'missing result fields': () => ({result: {}}),
  'non-string error': worker => ({error: 7, result: worker.result()}),
  'wrong document': worker => ({result: {...worker.result(), physical_document_id: 'OTHER'}}),
  'wrong schema': worker => ({result: {...worker.result(), schema_version: 2}}),
  'invalid input hash': worker => ({result: {...worker.result(), extraction_input_sha256: 'unknown'}}),
  'eligible result': worker => ({result: {...worker.result(), business_evidence_eligible: true}}),
  'authorized result': worker => ({result: {...worker.result(), execution_authorized: true}}),
};
for (const [name, reply] of Object.entries(invalidReplies)) {
  test('malformed reply fails closed for ' + name, async t => {
    const f = fixture(t);
    const worker = await failsThenReusesSlots(f, worker => worker.emit('message', reply(worker)),
      'EXTRACTION_WORKER_RESULT_INVALID');
    assert.equal(worker.terminated, 1);
  });
}

test('structured extraction error stops and releases the worker', async t => {
  const f = fixture(t);
  const worker = await failsThenReusesSlots(f,
    worker => worker.emit('message', {error: 'EXTRACTION_PDF_UNREADABLE'}), 'EXTRACTION_PDF_UNREADABLE');
  assert.equal(worker.terminated, 1);
});

test('worker runtime error stops and releases the worker', async t => {
  const f = fixture(t);
  const worker = await failsThenReusesSlots(f,
    worker => worker.emit('error', Error('synthetic worker failure')), 'EXTRACTION_WORKER_FAILED');
  assert.equal(worker.terminated, 1);
});

test('runtime error after a valid result cannot become success', async t => {
  const f = fixture(t);
  await failsThenReusesSlots(f, worker => {
    worker.reply(); worker.emit('error', Error('synthetic late worker error'));
  }, 'EXTRACTION_WORKER_FAILED');
});

for (const replyFirst of [false, true]) {
  test('deadline terminates and releases an active worker with reply=' + replyFirst, async t => {
    const f = fixture(t);
    const worker = await failsThenReusesSlots(f, worker => { if (replyFirst) worker.reply(); },
      'EXTRACTION_TIMEOUT', {timeoutMs: 25});
    assert.equal(worker.terminated, 1);
  });
}

test('constructor error closes the descriptor and releases its slot', async t => {
  const f = fixture(t);
  await failsThenReusesSlots(f, 'constructor-error', 'EXTRACTION_INPUT_UNAVAILABLE');
});

test('duplicate results cannot become success', async t => {
  const f = fixture(t);
  await failsThenReusesSlots(f, worker => {worker.reply(); worker.reply(); worker.finish(0);},
    'EXTRACTION_WORKER_RESULT_INVALID');
});

test('a different well-formed input hash is still refused by the outer binding check', async t => {
  const f = fixture(t);
  await failsThenReusesSlots(f, worker => {
    worker.emit('message', {result: {...worker.result(), extraction_input_sha256: '0'.repeat(64)}});
    worker.finish(0);
  }, 'EXTRACTION_INPUT_MISMATCH');
});

test('both slots remain reserved through reply until exit, then become reusable', async t => {
  const f = fixture(t);
  StubWorker.plans.push(worker => worker.reply(), worker => worker.reply());
  const first = f.run(), second = f.run();
  await new Promise(setImmediate);
  const [workerA, workerB] = StubWorker.instances.slice(-2);
  await assert.rejects(f.run(), {code: 'EXTRACTION_BUSY'});
  workerA.finish(0);
  await first;
  StubWorker.plans.push(complete);
  await f.run();
  workerB.finish(0);
  await second;
  await reuseBothSlots(f);
});

function observeNativeWorkers(t) {
  const workers = new Map(), active = new Set();
  let peak = 0;
  Object.defineProperty(workers, "peak", {get: () => peak});
  const emitDescriptor = Object.getOwnPropertyDescriptor(NativeWorker.prototype, 'emit');
  const terminateDescriptor = Object.getOwnPropertyDescriptor(NativeWorker.prototype, 'terminate');
  const emit = NativeWorker.prototype.emit, terminate = NativeWorker.prototype.terminate;
  NativeWorker.prototype.emit = function(event, ...args) {
    if (event === 'online') { active.add(this); peak = Math.max(peak, active.size); }
    if (event === 'exit') active.delete(this);
    if (event === 'message' || event === 'exit') {
      const state = workers.get(this) ?? {messages: 0, exitCode: undefined, terminations: 0};
      if (event === 'message') state.messages++;
      if (event === 'exit') state.exitCode = args[0];
      workers.set(this, state);
    }
    return emit.call(this, event, ...args);
  };
  NativeWorker.prototype.terminate = function(...args) {
    const state = workers.get(this) ?? {messages: 0, exitCode: undefined, terminations: 0};
    state.terminations++;
    workers.set(this, state);
    return terminate.apply(this, args);
  };
  t.after(() => {
    if (emitDescriptor) Object.defineProperty(NativeWorker.prototype, 'emit', emitDescriptor);
    else delete NativeWorker.prototype.emit;
    Object.defineProperty(NativeWorker.prototype, 'terminate', terminateDescriptor);
  });
  return workers;
}
const messagePorts = () => process.getActiveResourcesInfo().filter(name => name === 'MessagePort').length;
function assertNaturalWorkers(workers, count) {
  assert.equal(workers.size, count);
  for (const [worker, state] of workers) {
    assert.equal(state.messages, 1);
    assert.equal(state.exitCode, 0);
    assert.equal(state.terminations, 0);
    assert.equal(worker.threadId, -1);
  }
}

test('ordinary serial extraction repeats three times with natural cleanup', async t => {
  const f = fixture(t), workers = observeNativeWorkers(t), before = f.snapshot(), ports = messagePorts();
  const closedBefore = f.descriptorStats.closed;
  for (let iteration = 1; iteration <= 3; iteration++) {
    const result = await realExtract(f.repo, f.item.case_id, 'DOC', {timeoutMs: 10000});
    await new Promise(setImmediate);
    assert.equal(result.business_evidence_eligible, false);
    assert.equal(result.execution_authorized, false);
    assert(result.sources.length > 0);
    assert.equal(f.descriptors.size, 0);
    assert(messagePorts() <= ports);
    if(process.platform==='win32')assert(process.report.getReport().sharedObjects.some(path=>/skia.*\.node$/i.test(path)), 'native renderer must remain owned by the host through worker drain');
    console.log('NATIVE_SERIAL_COMPLETED ' + iteration + '/3');
  }
  assert.equal(f.snapshot(), before);
  assertNaturalWorkers(workers, 3);
  assert.equal(f.descriptorStats.closed - closedBefore, 3);
  assert.deepEqual(fs.readFileSync(f.repo.documentPath('DOC').path), f.bytes);
});

test('ordinary bounded concurrent pairs repeat twice with natural cleanup', async t => {
  const f = fixture(t);
  const quote = fs.readFileSync('tests/fixtures/p0-v1/quote.pdf');
  f.repo.saveDocument(f.item.case_id, {...f.record, id: 'QUOTE', size: quote.length}, quote, 'synthetic-quote.pdf');
  const workers = observeNativeWorkers(t), before = f.snapshot(), ports = messagePorts();
  const closedBefore = f.descriptorStats.closed;
  for (let round = 1; round <= 2; round++) {
    const results = await Promise.all(['DOC', 'QUOTE'].map(id =>
      realExtract(f.repo, f.item.case_id, id, {timeoutMs: 10000})));
    await new Promise(setImmediate);
    assert(results.every(result => !result.business_evidence_eligible && !result.execution_authorized && result.sources.length > 0));
    assert.equal(f.descriptors.size, 0);
    assert(messagePorts() <= ports);
    console.log('NATIVE_CONCURRENT_PAIR_COMPLETED ' + round + '/2');
  }
  assert.equal(f.snapshot(), before);
  assertNaturalWorkers(workers, 4);
  assert.equal(workers.peak, 2, "two ordinary native Workers must overlap; no serialization workaround");
  assert.equal(f.descriptorStats.closed - closedBefore, 4);
});
for (const mode of ['synchronous-throw', 'rejected-promise', 'long-pending']) {
  test('cleanup termination failure retains primary error and ownership at ' + mode, async t => {
    const f = fixture(t);
    const primary = Error('synthetic primary worker failure');
    const cleanup = Error('synthetic termination failure');
    let worker, resumeTermination;
    StubWorker.plans.push(instance => {
      worker = instance;
      worker.terminate = function() {
        this.terminated++;
        if (mode === 'synchronous-throw') throw cleanup;
        if (mode === 'rejected-promise') return Promise.reject(cleanup);
        return new Promise(resolve => { resumeTermination = resolve; });
      };
      worker.emit('error', primary);
    });
    const task = f.run().then(value => ({value}), error => ({error}));
    let timer;
    try {
      const outcome = await Promise.race([task, new Promise(resolve => {
        timer = setTimeout(() => resolve({pending: true}), 1500);
      })]);
      assert.equal(outcome.pending, undefined, 'foreground cleanup must have a bounded wait');
      assert.equal(outcome.error?.code, 'EXTRACTION_WORKER_FAILED');
      assert.equal(outcome.error.cause, primary);
      if (mode === 'long-pending') {
        assert.equal(outcome.error.cleanupError?.code, 'EXTRACTION_WORKER_CLEANUP_TIMEOUT');
        assert.equal(outcome.error.workerCleanup.graceExpired, true);
      } else assert.equal(outcome.error.cleanupError, cleanup);
      assert.equal(outcome.error.workerCleanup.status, 'PENDING');
      assert.equal(f.descriptors.size, 1, 'unconfirmed worker still owns its descriptor');
      assert.equal(f.descriptorStats.closed, 0);
      assert(worker.listenerCount('exit') > 0);
      await assert.rejects(f.run(), {code: 'EXTRACTION_CLEANUP_PENDING'});
      worker.reply();
      worker.emit('error', Error('synthetic late worker event'));
      assert.equal(f.descriptors.size, 1);
      worker.finish(1);
      await new Promise(setImmediate);
      assert.equal(outcome.error.workerCleanup.status, 'EXITED');
      assert.equal(f.descriptorStats.closed, 1);
      assert.equal(f.descriptors.size, 0);
      assert.equal(worker.eventNames().length, 0);
      worker.emit('message', {result: worker.result()});
      worker.emit('exit', 1);
      assert.equal(f.descriptorStats.closed, 1);
      await reuseBothSlots(f);
      assert.equal(worker.terminated, 1);
    } finally {
      clearTimeout(timer);
      worker?.finish(1);
      resumeTermination?.(1);
      await task;
      await new Promise(setImmediate);
    }
  });
}

test('task timeout retains its error when termination is rejected', async t => {
  const f = fixture(t), cleanup = Error('synthetic rejected timeout cleanup');
  let worker;
  StubWorker.plans.push(instance => {
    worker = instance;
    worker.terminate = function() { this.terminated++; return Promise.reject(cleanup); };
  });
  const error = await f.run({timeoutMs: 25}).then(() => assert.fail('timeout must fail'), error => error);
  try {
    assert.equal(error.code, 'EXTRACTION_TIMEOUT');
    assert.equal(error.cleanupError, cleanup);
    assert.equal(error.workerCleanup.status, 'PENDING');
    assert.equal(f.descriptorStats.closed, 0);
    await assert.rejects(f.run(), {code: 'EXTRACTION_CLEANUP_PENDING'});
  } finally { worker.finish(1); await new Promise(setImmediate); }
  assert.equal(f.descriptorStats.closed, 1);
  await reuseBothSlots(f);
});

test('termination promise completion alone cannot release unconfirmed worker ownership', async t => {
  const f = fixture(t);
  let worker;
  StubWorker.plans.push(instance => {
    worker = instance;
    worker.terminate = function() { this.terminated++; return Promise.resolve(1); };
    worker.emit('error', Error('synthetic worker error'));
  });
  const error = await f.run().then(() => assert.fail('worker error must fail'), error => error);
  try {
    assert.equal(error.code, 'EXTRACTION_WORKER_FAILED');
    assert.equal(error.cleanupError.code, 'EXTRACTION_WORKER_CLEANUP_TIMEOUT');
    assert.equal(error.workerCleanup.status, 'PENDING');
    assert.equal(f.descriptorStats.closed, 0);
    await assert.rejects(f.run(), {code: 'EXTRACTION_CLEANUP_PENDING'});
  } finally { worker.finish(1); await new Promise(setImmediate); }
  assert.equal(f.descriptorStats.closed, 1);
  await reuseBothSlots(f);
});

for (const fate of ['resolve', 'reject']) {
  test('late termination promise ' + fate + ' after confirmed exit cannot reclaim twice', async t => {
    const f = fixture(t), primary = Error('synthetic main failure'), cleanup = Error('synthetic late cleanup failure');
    let worker, finishTermination;
    StubWorker.plans.push(instance => {
      worker = instance;
      worker.terminate = function() {
        this.terminated++;
        return new Promise((resolve, reject) => { finishTermination = fate === 'resolve' ? resolve : reject; });
      };
      worker.emit('error', primary);
    });
    const task = f.run().then(() => assert.fail('main failure must be retained'), error => error);
    await new Promise(setImmediate);
    worker.finish(1);
    const error = await task;
    assert.equal(error.code, 'EXTRACTION_WORKER_FAILED');
    assert.equal(error.cause, primary);
    assert.equal(error.workerCleanup.status, 'EXITED');
    assert.equal(error.cleanupError, undefined);
    assert.equal(worker.eventNames().length, 0);
    assert.equal(f.descriptorStats.closed, 1);
    finishTermination(fate === 'resolve' ? 1 : cleanup);
    await new Promise(setImmediate);
    assert.equal(error.cleanupError, fate === 'reject' ? cleanup : undefined);
    assert.equal(error.workerCleanup.status, 'EXITED');
    worker.emit('message', {result: worker.result()});
    worker.emit('exit', 1);
    assert.equal(f.descriptorStats.closed, 1);
    await reuseBothSlots(f);
    assert.equal(worker.terminated, 1);
  });
}

test('each retained worker must exit before admission resumes and slots release once', async t => {
  const f = fixture(t), retained = [];
  const plan = worker => {
    retained.push(worker);
    worker.terminate = function() { this.terminated++; throw Error('synthetic cleanup failure'); };
    worker.emit('error', Error('synthetic worker failure'));
  };
  StubWorker.plans.push(plan, plan);
  const errors = await Promise.all([f.run(), f.run()].map(task => task.catch(error => error)));
  try {
    assert(errors.every(error => error.code === 'EXTRACTION_WORKER_FAILED'));
    assert.equal(f.descriptors.size, 2);
    retained[0].finish(1);
    await new Promise(setImmediate);
    assert.equal(f.descriptors.size, 1);
    assert.equal(f.descriptorStats.closed, 1);
    retained[0].emit('exit', 1);
    await assert.rejects(f.run(), {code: 'EXTRACTION_CLEANUP_PENDING'});
    retained[1].finish(1);
    await new Promise(setImmediate);
    assert.equal(f.descriptorStats.closed, 2);
    StubWorker.plans.push(worker => worker.reply(), worker => worker.reply());
    const first = f.run(), second = f.run();
    await new Promise(setImmediate);
    await assert.rejects(f.run(), {code: 'EXTRACTION_BUSY'});
    for (const worker of StubWorker.instances.slice(-2)) worker.finish(0);
    await Promise.all([first, second]);
    assert.equal(f.descriptorStats.closed, 4);
  } finally {
    for (const worker of retained) worker.finish(1);
    await new Promise(setImmediate);
  }
});

async function isolatedCloseFailureExtract(label) {
  const url = serviceUrl + '?synthetic-close-failure=' + encodeURIComponent(label);
  globalThis[stubKey] = StubWorker;
  const hook = registerHooks({resolve(specifier, context, next) {
    if (specifier === 'node:worker_threads' && context.parentURL === url) {
      return {url: 'data:text/javascript,export const Worker = globalThis[Symbol.for("brokerdesk.synthetic-worker-lifecycle")];',
        shortCircuit: true};
    }
    return next(specifier, context);
  }});
  try { return (await import(url)).extractSavedDocument; }
  finally { hook.deregister(); delete globalThis[stubKey]; }
}

function closeFailureDouble(f, actuallyCloses) {
  const close = fs.closeSync, error = Error('synthetic file close failure');
  let attempts = 0, descriptor;
  fs.closeSync = function(fd) {
    if (!f.descriptors.has(fd)) return close(fd);
    attempts++;
    descriptor = fd;
    if (actuallyCloses) close(fd);
    throw error;
  };
  syncBuiltinESMExports();
  return {error, get attempts() { return attempts; }, dispose() {
    fs.closeSync = close; syncBuiltinESMExports();
    // Only this double knows it failed before the real close. Test cleanup can
    // close that known-open handle. Production must keep the outcome UNKNOWN.
    if (!actuallyCloses && descriptor !== undefined && f.descriptors.has(descriptor)) close(descriptor);
  }};
}

for (const actuallyCloses of [false, true]) {
  test('close failure quarantines successful task with actualClose=' + actuallyCloses, async t => {
    const extract = await isolatedCloseFailureExtract('success-' + actuallyCloses), f = fixture(t);
    const fault = closeFailureDouble(f, actuallyCloses);
    let worker;
    StubWorker.plans.push(instance => { worker = instance; complete(worker); });
    try {
      const error = await extract(f.repo, f.item.case_id, 'DOC').then(
        () => assert.fail('unknown close outcome must fail'), error => error);
      assert.equal(error.code, 'EXTRACTION_CLEANUP_FAILED');
      assert.equal(error.cause, fault.error);
      assert.equal(error.cleanupError, fault.error);
      assert.deepEqual(error.resourceCleanup, {descriptorStatus: 'UNKNOWN', capacityRetained: true});
      assert.equal(f.descriptors.size, actuallyCloses ? 0 : 1, 'only the stand-in knows actual closure');
      assert.equal(fault.attempts, 1);
      await assert.rejects(extract(f.repo, f.item.case_id, 'DOC'), {code: 'EXTRACTION_CLEANUP_PENDING'});
      worker.emit('exit', 0);
      worker.emit('message', {result: worker.result()});
      assert.equal(fault.attempts, 1, 'no blind descriptor retry after late events');
      assert.deepEqual(error.resourceCleanup, {descriptorStatus: 'UNKNOWN', capacityRetained: true});
    } finally { fault.dispose(); }
  });
}

for (const lateExit of [false, true]) {
  test('close failure preserves primary error with lateExit=' + lateExit, async t => {
    const extract = await isolatedCloseFailureExtract('primary-' + lateExit), f = fixture(t);
    const fault = closeFailureDouble(f, false), primary = Error('synthetic worker failure');
    const termination = Error('synthetic termination failure');
    let worker;
    StubWorker.plans.push(instance => {
      worker = instance;
      if (lateExit) worker.terminate = function() { this.terminated++; throw termination; };
      worker.emit('error', primary);
    });
    try {
      const error = await extract(f.repo, f.item.case_id, 'DOC').then(
        () => assert.fail('worker failure must surface'), error => error);
      assert.equal(error.code, 'EXTRACTION_WORKER_FAILED');
      assert.equal(error.cause, primary);
      if (lateExit) {
        assert.equal(fault.attempts, 0);
        assert.equal(error.cleanupError, termination);
        worker.finish(1);
        await new Promise(setImmediate);
      }
      assert.equal(error.workerCleanup.status, 'EXITED', 'thread exit alone does not certify descriptor closure');
      assert.deepEqual(error.resourceCleanup, {descriptorStatus: 'UNKNOWN', capacityRetained: true});
      assert.equal(error.cleanupError, lateExit ? termination : fault.error);
      assert.deepEqual(error.cleanupErrors, lateExit ? [termination, fault.error] : [fault.error]);
      assert.equal(fault.attempts, 1);
      assert.equal(worker.eventNames().length, 0);
      await assert.rejects(extract(f.repo, f.item.case_id, 'DOC'), {code: 'EXTRACTION_CLEANUP_PENDING'});
      worker.emit('exit', 1);
      assert.equal(fault.attempts, 1);
      assert.equal(error.code, 'EXTRACTION_WORKER_FAILED');
    } finally { worker?.finish(1); fault.dispose(); }
  });
}
