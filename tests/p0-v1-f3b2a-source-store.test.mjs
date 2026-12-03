import test from 'node:test';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
import {createBlankHabCase} from '../lib/case-factories.ts';
import {captureDocumentVersion, readDocumentVersion, storeSourceObservation, listSourceObservations}
  from '../local-server/source-observation-store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'brokerdesk-f3b2a-'));
  const paths = resolveDataPaths({...process.env, BROKERDESK_DATA_DIR: root});
  const db = openDatabase(paths.database);
  const repo = new LocalRepositories(db, paths);
  t.after(() => { db.close(); rmSync(root, {recursive: true, force: true}); });
  const item = createBlankHabCase();
  repo.upsertCase({case: item}, 'CREATE_CASE');
  const bytes = readFileSync('tests/fixtures/p0-v1/application.pdf');
  const record = {id: 'DOC', fileName: 'synthetic.pdf', mimeType: 'application/pdf',
    size: bytes.length, documentType: 'OTHER', state: 'UPLOADED'};
  repo.saveDocument(item.case_id, record, bytes, 'synthetic.pdf');
  const version = captureDocumentVersion(repo, item.case_id, 'DOC');
  const read = () => readDocumentVersion(repo, item.case_id, 'DOC', version.id);
  // Authored observation tests storage, never parser accuracy or execution origin.
  const result = {physical_document_id: 'DOC', extraction_input_sha256: version.sha256,
    business_evidence_eligible: false, execution_authorized: false, sources: []};
  const save = value => storeSourceObservation(repo, item.case_id, 'DOC', version.id, value);
  const list = () => listSourceObservations(repo, item.case_id, 'DOC', version.id);
  return {root, paths, db, repo, item, record, bytes, version, read, result, save, list};
}

test('captured bytes survive source mutation and returned buffer mutation', t => {
  const f = fixture(t);
  assert.equal(f.version.sha256, createHash('sha256').update(f.bytes).digest('hex'));
  writeFileSync(f.repo.documentPath('DOC').path, 'changed synthetic bytes');
  f.read().bytes.fill(0);
  assert.deepEqual(f.read().bytes, f.bytes);
  assert.equal(f.read().business_evidence_eligible, false);
});

test('versions and observations reject SQL updates and eligibility escalation', t => {
  const f = fixture(t), saved = f.save(f.result);
  assert.throws(() => f.db.prepare('UPDATE server_document_versions SET sha256=? WHERE id=?')
    .run('0'.repeat(64), f.version.id), /immutable/);
  assert.throws(() => f.db.prepare('UPDATE server_source_observations SET result_json=? WHERE id=?')
    .run('{}', saved.id), /immutable/);
  assert.throws(() => f.db.prepare(`INSERT INTO server_source_observations
    (id,version_id,result_json,business_evidence_eligible,created_at) VALUES(?,?,?,?,?)`)
    .run('FORGED', f.version.id, '{}', 1, new Date().toISOString()), /CHECK/);
  assert.deepEqual(f.read().bytes, f.bytes);
});

test('foreign Case, Document, missing version and forged bindings are refused', t => {
  const f = fixture(t);
  assert.throws(() => readDocumentVersion(f.repo, 'OTHER', 'DOC', f.version.id),
    {code: 'SOURCE_STORE_VERSION_NOT_FOUND'});
  assert.throws(() => readDocumentVersion(f.repo, f.item.case_id, 'OTHER', f.version.id),
    {code: 'SOURCE_STORE_VERSION_NOT_FOUND'});
  assert.throws(() => readDocumentVersion(f.repo, f.item.case_id, 'DOC', 'MISSING'),
    {code: 'SOURCE_STORE_VERSION_NOT_FOUND'});
  for (const change of [{physical_document_id: 'OTHER'}, {extraction_input_sha256: '0'.repeat(64)},
    {business_evidence_eligible: true}, {execution_authorized: true}]) {
    assert.throws(() => f.save({...f.result, ...change}), {code: 'SOURCE_STORE_BINDING_INVALID'});
  }
  assert.throws(() => f.save({toJSON: () => ({...f.result, execution_authorized: true})}),
    {code: 'SOURCE_STORE_BINDING_INVALID'});
  assert.equal(f.list().length, 0);
});

test('normal record updates cannot alter independent version or observation rows', t => {
  const f = fixture(t), saved = f.save(f.result), before = f.list();
  f.repo.updateDocument('DOC', {...f.record, version_id: 'FORGED', server_source_observations: [],
    business_evidence_eligible: true, sourceHash: 'FORGED'});
  assert.deepEqual(f.list(), before);
  assert.deepEqual(f.read().bytes, f.bytes);
  assert.equal(saved.business_evidence_eligible, false);
  assert.equal(f.list()[0].execution_authorized, false);
});

test('result and audit write roll back together when audit fails', t => {
  const f = fixture(t);
  f.db.exec(`CREATE TRIGGER reject_test_audit BEFORE INSERT ON audit_events
    WHEN NEW.action='STORE_SOURCE_OBSERVATION' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END;`);
  assert.throws(() => f.save(f.result), error => {
    assert.match(error.message, /synthetic audit failure/);
    assert.equal(error.sourceStore.commitOutcome, 'NOT_ATTEMPTED');
    assert.equal(typeof error.sourceStore.operationId, 'string');
    return true;
  });
  assert.equal(f.list().length, 0);
});

test('capture rejects a concurrently changed row and leaves no partial version', t => {
  const f = fixture(t), get = f.repo.getDocument.bind(f.repo);
  let calls = 0;
  f.repo.getDocument = id => {
    const row = get(id);
    return ++calls > 1 ? {...row, record_json: '{}'} : row;
  };
  assert.throws(() => captureDocumentVersion(f.repo, f.item.case_id, 'DOC'),
    {code: 'SOURCE_STORE_DOCUMENT_CHANGED'});
  assert.equal(f.db.prepare('SELECT count(*) n FROM server_document_versions').get().n, 1);
});

test('caller transaction is preserved and source deletion retains existing cascade behavior', t => {
  const f = fixture(t);
  f.db.exec('BEGIN IMMEDIATE');
  assert.throws(() => f.save(f.result), {code: 'SOURCE_STORE_TRANSACTION_ACTIVE'});
  assert.equal(f.db.isTransaction, true);
  f.db.exec('ROLLBACK');
  f.save(f.result);
  f.repo.deleteDocument('DOC');
  assert.equal(f.db.prepare('SELECT count(*) n FROM server_document_versions').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM server_source_observations').get().n, 0);
});

test('reopen is idempotent, preserves observations and never backfills legacy documents', t => {
  const f = fixture(t);
  f.save(f.result);
  f.repo.saveDocument(f.item.case_id, {...f.record, id: 'LEGACY'}, f.bytes, 'legacy-synthetic.pdf');
  const second = openDatabase(f.paths.database);
  try {
    const repo = new LocalRepositories(second, f.paths);
    assert.deepEqual(readDocumentVersion(repo, f.item.case_id, 'DOC', f.version.id).bytes, f.bytes);
    assert.equal(listSourceObservations(repo, f.item.case_id, 'DOC', f.version.id).length, 1);
    assert.equal(second.prepare('SELECT count(*) n FROM server_document_versions WHERE document_id=?')
      .get('LEGACY').n, 0);
  } finally { second.close(); }
});

test('real HTTP PUT cannot change the internal rows', async t => {
  const f = fixture(t);
  f.save(f.result);
  const before = f.list();
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.execPath, ['local-server/server.mjs'], {
    env: {...process.env, BROKERDESK_DATA_DIR: f.root, BROKERDESK_LOCAL_API_PORT: String(port)},
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics += data; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Synthetic server startup timed out: ' + diagnostics)), 15000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(Error('Server exited: ' + code + diagnostics)); });
      child.stdout.on('data', data => {
        if (String(data).includes('local storage ready')) { clearTimeout(timer); resolve(); }
      });
    });
    const response = await fetch(`http://127.0.0.1:${port}/documents/DOC`, {
      method: 'PUT', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({record: {...f.record, version_id: 'FORGED',
        server_source_observations: [], business_evidence_eligible: true}}),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(f.list(), before);
    assert.deepEqual(f.read().bytes, f.bytes);
  } finally {
    if (child.exitCode === null) child.kill();
    await exited;
  }
});

test('pre-F3B2A database upgrades without changing existing document JSON', t => {
  const f = fixture(t);
  const before = f.repo.getDocument('DOC').record_json;
  f.db.exec('DROP TABLE server_source_observations; DROP TABLE server_document_versions;');
  const upgraded = openDatabase(f.paths.database);
  try {
    assert.equal(upgraded.prepare('SELECT record_json FROM documents WHERE id=?').get('DOC').record_json, before);
    assert.equal(upgraded.prepare('SELECT count(*) n FROM server_document_versions').get().n, 0);
    assert.equal(upgraded.prepare('SELECT count(*) n FROM server_source_observations').get().n, 0);
  } finally { upgraded.close(); }
});

function databaseProxy(db, overrides) {
  return new Proxy(db, {get(target, key) {
    if (Object.hasOwn(overrides, key)) return overrides[key];
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }});
}

test('write verifies one bounded content read before its transaction and list reads no PDF', t => {
  const f = fixture(t), queries = [];
  const proxy = databaseProxy(f.db, {prepare(sql) {
    queries.push({sql, inTransaction: f.db.isTransaction});
    return f.db.prepare(sql);
  }});
  const repo = new LocalRepositories(proxy, f.paths);
  storeSourceObservation(repo, f.item.case_id, 'DOC', f.version.id, f.result);
  const contentReads = queries.filter(query => /v\.content/i.test(query.sql));
  assert.equal(contentReads.length, 1);
  assert.equal(contentReads[0].inTransaction, false);
  assert(queries.some(query => query.inTransaction && /SELECT v\.id,v\.document_id/.test(query.sql)));
  queries.length = 0;
  assert.equal(listSourceObservations(repo, f.item.case_id, 'DOC', f.version.id).length, 1);
  assert(queries.every(query => !/v\.\*|v\.content/i.test(query.sql)));
  readDocumentVersion(repo, f.item.case_id, 'DOC', f.version.id);
  assert.equal(queries.filter(query => /v\.content/i.test(query.sql)).length, 1);
});
test('keyset pagination has stable order, hard row limits and validated cursors', t => {
  const f = fixture(t);
  for (let index = 0; index < 25; index++) f.save({...f.result, sequence: index});
  const expected = f.db.prepare('SELECT id FROM server_source_observations ORDER BY created_at,id')
    .all().map(row => row.id);
  assert.equal(f.list().length, 10);
  assert.equal(listSourceObservations(f.repo, f.item.case_id, 'DOC', f.version.id, {limit: 20}).length, 20);
  const received = [];
  let afterId;
  for (let page = 0; page < 5; page++) {
    const rows = listSourceObservations(f.repo, f.item.case_id, 'DOC', f.version.id, {limit: 7, afterId});
    if (!rows.length) break;
    received.push(...rows.map(row => row.id));
    afterId = rows.at(-1).id;
  }
  assert.deepEqual(received, expected);
  for (const options of [{limit: 21}, {limit: 0}, {limit: 1.5}, {afterId: 'MISSING'}, {afterId: ''}, null]) {
    assert.throws(() => listSourceObservations(f.repo, f.item.case_id, 'DOC', f.version.id, options),
      {code: 'SOURCE_STORE_PAGE_INVALID'});
  }
});

test('byte budget returns a bounded prefix and cursor continues past large observations', t => {
  const f = fixture(t);
  for (let index = 0; index < 3; index++) {
    f.save({...f.result, sequence: index, text: 'x'.repeat(4 * 1024 * 1024)});
  }
  const ids = [];
  let afterId;
  for (let page = 0; page < 3; page++) {
    const rows = listSourceObservations(f.repo, f.item.case_id, 'DOC', f.version.id, {afterId});
    assert.equal(rows.length, 1, 'two payloads would exceed the 8 MiB page budget');
    assert(Buffer.byteLength(JSON.stringify(rows[0].result)) <= 8 * 1024 * 1024);
    ids.push(rows[0].id);
    afterId = rows[0].id;
  }
  assert.equal(new Set(ids).size, 3);
  assert.equal(listSourceObservations(f.repo, f.item.case_id, 'DOC', f.version.id, {afterId}).length, 0);
});

test('independent connection rename, update, replacement and deletion preserve ownership checks', t => {
  const f = fixture(t), second = openDatabase(f.paths.database);
  try {
    const repo = new LocalRepositories(second, f.paths);
    const otherCase = createBlankHabCase();
    repo.upsertCase({case: otherCase}, 'CREATE_CASE');
    repo.saveDocument(otherCase.case_id, {...f.record, id: 'OTHER'}, f.bytes, 'other-synthetic.pdf');
    const otherVersion = captureDocumentVersion(repo, otherCase.case_id, 'OTHER');
    assert.throws(() => readDocumentVersion(f.repo, f.item.case_id, 'OTHER', otherVersion.id),
      {code: 'SOURCE_STORE_VERSION_NOT_FOUND'});
    repo.renameDocument('DOC', 'renamed-synthetic');
    repo.updateDocument('DOC', {...f.record, title: 'ordinary edit'});
    assert.deepEqual(f.read().bytes, f.bytes);
    f.save(f.result);
    assert.equal(listSourceObservations(repo, f.item.case_id, 'DOC', f.version.id).length, 1);
    repo.saveDocument(f.item.case_id, {...f.record, id: 'REPLACEMENT'}, f.bytes,
      'replacement-synthetic.pdf', 'REPLACE_DOCUMENT', 'DOC');
    for (const operation of [f.read, f.list, () => f.save(f.result)]) {
      assert.throws(operation, {code: 'SOURCE_STORE_VERSION_NOT_FOUND'});
    }
    repo.deleteCase(otherCase.case_id);
    assert.throws(() => readDocumentVersion(f.repo, otherCase.case_id, 'OTHER', otherVersion.id),
      {code: 'SOURCE_STORE_VERSION_NOT_FOUND'});
  } finally { second.close(); }
});

for (const phase of ['before-commit', 'after-commit', 'rollback-failure']) {
  test('transaction fault injection preserves outcome and cleanup at ' + phase, t => {
    const f = fixture(t);
    let commitInjected = false;
    const proxy = databaseProxy(f.db, {exec(sql) {
      if (sql === 'COMMIT' && !commitInjected) {
        commitInjected = true;
        if (phase === 'after-commit') f.db.exec(sql);
        throw Error('synthetic commit response failure');
      }
      if (sql === 'ROLLBACK' && phase === 'rollback-failure') throw Error('synthetic rollback failure');
      return f.db.exec(sql);
    }});
    const repo = new LocalRepositories(proxy, f.paths);
    let failure;
    try {
      storeSourceObservation(repo, f.item.case_id, 'DOC', f.version.id, f.result);
      assert.fail('injected failure must surface');
    } catch (error) { failure = error; }
    assert.match(failure.message, /synthetic commit response failure/);
    assert.equal(failure.sourceStore.commitOutcome, 'UNKNOWN');
    assert.equal(typeof failure.sourceStore.operationId, 'string');
    if (phase === 'rollback-failure') {
      assert.match(failure.rollbackError.message, /synthetic rollback failure/);
      assert.equal(f.db.isTransaction, true, 'caller must retain diagnostic and clean up the failed connection');
      f.db.exec('ROLLBACK');
    }
    assert.equal(f.db.isTransaction, false);
    const second = openDatabase(f.paths.database);
    try {
      const stored = second.prepare('SELECT id FROM server_source_observations WHERE id=?')
        .get(failure.sourceStore.operationId);
      assert.equal(Boolean(stored), phase === 'after-commit');
      assert.equal(second.prepare("SELECT count(*) n FROM audit_events WHERE action='STORE_SOURCE_OBSERVATION'")
        .get().n, phase === 'after-commit' ? 1 : 0);
    } finally { second.close(); }
    if (phase !== 'after-commit') assert.equal(f.list().length, 0);
  });
}

test('actual DDL declares explicit non-null identifiers', t => {
  const f = fixture(t);
  for (const table of ['server_document_versions', 'server_source_observations']) {
    const columns = f.db.prepare('PRAGMA table_info(' + table + ')').all();
    assert.equal(columns.find(column => column.name === 'id').notnull, 1);
  }
});

test('independent replacement between metadata read and final transaction refuses stale observation', t => {
  const f = fixture(t), second = openDatabase(f.paths.database);
  try {
    const writer = new LocalRepositories(second, f.paths);
    let replaced = false;
    const proxy = databaseProxy(f.db, {exec(sql) {
      if (sql === 'BEGIN IMMEDIATE' && !replaced) {
        replaced = true;
        writer.saveDocument(f.item.case_id, {...f.record, id: 'NEW'}, f.bytes,
          'new-synthetic.pdf', 'REPLACE_DOCUMENT', 'DOC');
      }
      return f.db.exec(sql);
    }});
    const reader = new LocalRepositories(proxy, f.paths);
    assert.throws(() => storeSourceObservation(reader, f.item.case_id, 'DOC', f.version.id, f.result),
      {code: 'SOURCE_STORE_VERSION_NOT_FOUND'});
    assert.equal(replaced, true);
    assert.equal(f.db.isTransaction, false);
    assert.equal(f.db.prepare('SELECT count(*) n FROM server_source_observations').get().n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM audit_events WHERE action='STORE_SOURCE_OBSERVATION'")
      .get().n, 0);
  } finally { second.close(); }
});

for (const condition of ['short-content', 'hash-mismatch', 'unavailable-content', 'oversized-length']) {
  test('synthetic storage read integrity failure is refused by read and write at ' + condition, t => {
    const f = fixture(t);
    // Test doubles emulate ordinary incomplete/inconsistent storage reads.
    // The actual database, immutable rows and source bytes remain untouched.
    const proxy = databaseProxy(f.db, {prepare(sql) {
      const statement = f.db.prepare(sql);
      if (!/v\.content/i.test(sql)) return statement;
      return {get(...args) {
        const row = statement.get(...args);
        if (condition === 'short-content') return {...row, content: row.content.subarray(1)};
        if (condition === 'hash-mismatch') return {...row, content: new Uint8Array(row.byte_length)};
        if (condition === 'unavailable-content') return {...row, content: null};
        return {...row, byte_length: 50 * 1024 * 1024 + 1};
      }};
    }});
    const repo = new LocalRepositories(proxy, f.paths);
    assert.throws(() => readDocumentVersion(repo, f.item.case_id, 'DOC', f.version.id),
      {code: 'SOURCE_STORE_VERSION_CORRUPT'});
    assert.throws(() => storeSourceObservation(repo, f.item.case_id, 'DOC', f.version.id, f.result),
      {code: 'SOURCE_STORE_VERSION_CORRUPT'});
    assert.equal(f.db.isTransaction, false);
    assert.equal(f.list().length, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM audit_events WHERE action='STORE_SOURCE_OBSERVATION'")
      .get().n, 0);
    assert.deepEqual(f.read().bytes, f.bytes);
  });
}

test('final metadata check binds every verified version field without a second BLOB read', t => {
  const f = fixture(t);
  for (const key of ['id', 'document_id', 'sha256', 'byte_length', 'mime_type', 'created_at']) {
    let contentReads = 0;
    const proxy = databaseProxy(f.db, {prepare(sql) {
      const statement = f.db.prepare(sql);
      if (/v\.content/i.test(sql)) { contentReads++; return statement; }
      if (!/SELECT v\.id,v\.document_id/.test(sql)) return statement;
      return {get(...args) {
        const row = statement.get(...args);
        return {...row, [key]: key === 'byte_length' ? row[key] + 1 : row[key] + '-different'};
      }};
    }});
    const repo = new LocalRepositories(proxy, f.paths);
    assert.throws(() => storeSourceObservation(repo, f.item.case_id, 'DOC', f.version.id, f.result),
      {code: 'SOURCE_STORE_VERSION_CHANGED'}, key);
    assert.equal(contentReads, 1, key);
    assert.equal(f.db.isTransaction, false);
  }
  assert.equal(f.list().length, 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM audit_events WHERE action='STORE_SOURCE_OBSERVATION'")
    .get().n, 0);
});

test('capture rejects a normal synthetic file rename during descriptor read and closes the descriptor', t => {
  const f = fixture(t), read = fs.readSync;
  let renamed = false, capturedFd;
  fs.readSync = function(fd, ...args) {
    const count = read.call(this, fd, ...args);
    if (!renamed) {
      capturedFd = fd;
      fs.renameSync(f.repo.documentPath('DOC').path, join(f.paths.documents, f.item.case_id, 'moved-synthetic.pdf'));
      renamed = true;
    }
    return count;
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => captureDocumentVersion(f.repo, f.item.case_id, 'DOC'),
      {code: 'SOURCE_STORE_INPUT_CHANGED'});
  } finally { fs.readSync = read; syncBuiltinESMExports(); }
  assert.equal(renamed, true);
  assert.throws(() => fs.fstatSync(capturedFd), {code: 'EBADF'});
  assert.equal(f.db.prepare('SELECT count(*) n FROM server_document_versions').get().n, 1);
});
