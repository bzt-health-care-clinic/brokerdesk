import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { nodePdfAdapter, makePdf } from './helpers/p0-v1-pdf.mjs';
import { analyzePdfPackage } from '../lib/package-analysis.ts';
import { activeParsedSources } from '../lib/active-evidence.ts';
import { reconcileDocumentsIntoCase } from '../lib/reconciliation.ts';
import { createBlankHabCase } from '../lib/case-factories.ts';
import { openDatabase } from '../local-server/database.mjs';
import { resolveDataPaths } from '../local-server/paths.mjs';
import { LocalRepositories } from '../local-server/repositories.mjs';
import { SubmissionPilotService } from '../local-server/submission-service.mjs';
import { authoritativeIntake } from '../local-server/intake-bridge.mjs';
import { requestRapidOcr } from '../local-server/local-rapidocr.mjs';
import { currentRapidOcrOptions } from './helpers/current-local-ocr.mjs';
import { claimRows, normalizedClaim } from '../lib/claim-records.ts';

const base = 'tests/fixtures/p0-v1/';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const gold = name => JSON.parse(readFileSync(base + name + '.gold.json'));
const bytes = name => readFileSync(base + name + '.pdf');
const realOcr = { extract: file => requestRapidOcr(file, currentRapidOcrOptions()) };
const noOcr = { extract() { throw Object.assign(Error('Deliberately unavailable; no OCR result is supplied'), { code: 'OCR_NOT_CONFIGURED' }); } };
async function analyze(name, id = name, ocr = noOcr) {
  const data = bytes(name);
  return analyzePdfPackage({ id, fileName: name + '.pdf', mimeType: 'application/pdf', size: data.length,
    documentType: 'OTHER', classification: { documentType: 'OTHER', confidence: 0, reason: 'Not analyzed' }, state: 'UPLOADED' },
  new File([data], name + '.pdf', { type: 'application/pdf' }), nodePdfAdapter, ocr, { maxOcrBytes: 8 * 1024 * 1024 });
}

for (const name of ['application', 'quote', 'rotated']) test(`NATIVE: ${name} real PDF.js -> page runner -> parser -> physical evidence`, async () => {
  const expected = gold(name), record = await analyze(name);
  assert.equal(sha(bytes(name)), expected.sha256);
  assert.equal(record.sourceHash, expected.sha256);
  assert.equal(record.packagePages.length, expected.pageCount);
  assert.deepEqual(record.logicalDocuments.map(s => [s.documentType, s.startPage, s.endPage]), expected.sections.map(s => [s.type, s.start, s.end]));
  const source = activeParsedSources(record)[0];
  assert(source, 'No active extracted source');
  for (const [key, field] of Object.entries(expected.fields)) {
    assert.equal(source.data[key], field.value, `${name}.${key}`);
    assert(source.fieldEvidence[key]?.some(e => e.page === field.page), `${key} physical page missing`);
  }
  for (const key of expected.missingFields) assert.equal(source.data[key], undefined, `Invented missing field ${key}`);
  assert.equal(source.documentId, record.id);
  assert.equal(source.logicalDocumentId, record.logicalDocuments[0].id);
  assert.notEqual(record.packagePages[0].sourceHash, record.sourceHash, 'Page cache hash must not impersonate original SHA');
});

for (const name of ['scan', 'mixed']) test(`PDF_STRUCTURE: ${name} image page is not blank or native text`, async () => {
  const spec = gold(name), input = bytes(name);
  assert.equal(sha(input), spec.sha256);
  const source = await nodePdfAdapter.open(new File([input], name + '.pdf'));
  try {
    assert.equal(source.pageCount, spec.pageCount);
    for (const [index, page] of spec.pages.entries()) {
      if (!page.scan) continue;
      assert.equal((await source.embeddedText(index + 1)).trim(), '');
      assert.equal(await source.isBlankPage(index + 1), false);
      assert((await source.renderPage(index + 1, 8 * 1024 * 1024)).size > 1000);
    }
  } finally { await source.close(); }
  const record = await analyze(name);
  assert.equal(record.state, 'NEEDS_REVIEW');
  assert(record.packagePages.some(p => p.pageOcrStatus === 'NEEDS_OCR'));
});


for (const name of ['scan', 'mixed']) test(`REAL_OCR: ${name} actual selected RapidOCR extraction`, async () => {
  const record = await analyze(name, name, realOcr);
  assert(record.packagePages.every(p => p.extractionStatus === 'COMPLETE'));
  assert.equal(record.sourceHash,gold(name).sha256);
  assert.equal(record.state,'NEEDS_REVIEW');
  const scanSource=record.parsedSources.find(source=>source.documentType==='HAB_APPLICATION');
  for(const [field,expected] of Object.entries(gold(name).fields)){
    assert.equal(scanSource.data[field],expected.value,field);
    const scanPage=gold(name).pages.findIndex(page=>page.scan)+1;
    assert(scanSource.fieldEvidence[field].some(e=>e.page===scanPage&&e.provider==='rapidocr_onnx'),field+' scan source page');
  }
  const scanPage = gold(name).pages.findIndex(p => p.scan) + 1;
  assert(record.parsedSources.some(s => s.data.namedInsured === 'SYNTHETIC HOME PERSON' && s.fieldEvidence.namedInsured.some(e => e.page === scanPage)));
});

test('NATIVE_CONFLICT: duplicate conflicting dates cannot become an unqualified parsed value', async () => {
  const record = await analyze('conflict');
  const source = activeParsedSources(record)[0];
  assert(record.state === 'NEEDS_REVIEW' || source?.warnings.length || !source?.data.effectiveDate,
    JSON.stringify({ expected: 'ambiguous effectiveDate flagged', actualState: record.state, actualData: source?.data, warnings: source?.warnings }));
});

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'brokerdesk-p0-v1-'));
  const connections = [];
  t.after(() => { for (const db of connections) db.close(); rmSync(root, { recursive: true, force: true }); });
  function workstation(name) {
    const paths = resolveDataPaths({ ...process.env, BROKERDESK_DATA_DIR: join(root, name) });
    const db = openDatabase(paths.database); connections.push(db);
    const repo = new LocalRepositories(db, paths);
    return { db, repo, service: new SubmissionPilotService(db, paths, repo) };
  }
  const broker = workstation('broker'), auditor = workstation('auditor');
  const app = await analyze('application', 'APP'), quote = await analyze('quote', 'QUOTE');
  let item = reconcileDocumentsIntoCase(createBlankHabCase(), [app, quote]);
  item.policy.client_code = 'SYNP0'; item.policy.company = 'Pembridge';
  broker.repo.upsertCase({ case: item }, 'CREATE_CASE');
  broker.repo.saveDocument(item.case_id, app, bytes('application'), 'same.pdf');
  broker.repo.saveDocument(item.case_id, quote, bytes('quote'), 'same.pdf');
  // Explicit synthetic human attestation, not a claim that a parser verified a signature.
  broker.repo.saveSignedCase(item.case_id, { ...broker.repo.getCase(item.case_id), signed_document_id: app.id, signed_logical_document_id: app.logicalDocuments[0].id }, 'SIGNED_VERIFIED');
  broker.repo.saveNamedInsuredComparison(item.case_id, { verified: true, applicationDocumentId: app.id, applicationLogicalDocumentId: app.logicalDocuments[0].id,
    quoteDocumentId: quote.id, quoteLogicalDocumentId: quote.logicalDocuments[0].id, applicationNames: ['SYNTHETIC HOME PERSON'], quoteNames: ['SYNTHETIC HOME PERSON'] });
  return { broker, auditor, item, app, quote };
}
const exporter = f => f.broker.service.exportCase(f.item.case_id, { id: 'PILOT-BROKER-1', name: 'Synthetic Broker' });

test('ROUND_TRIP: real parsed fields, same filenames, bytes, SHA, pages and logical references survive independent Auditor DB', async t => {
  const f = await fixture(t), original = f.broker.repo.listDocuments(f.item.case_id);
  const pkg = exporter(f), imported = f.auditor.service.importArchive(pkg.archive);
  assert.equal(imported.imported, true);
  const after = f.auditor.repo.listDocuments(imported.case_id);
  assert.equal(after.length, 2);
  for (const before of original) {
    const record = after.find(r => r.sourceHash === before.sourceHash);
    assert(record); assert.notEqual(record.id, before.id);
    assert.deepEqual(readFileSync(f.auditor.repo.documentPath(record.id).path), readFileSync(f.broker.repo.documentPath(before.id).path));
    const a = activeParsedSources(before)[0], b = activeParsedSources(record)[0];
    assert(b, 'Imported mapped source remains active');
    assert.equal(b.documentId, record.id); assert.equal(b.logicalDocumentId, record.logicalDocuments[0].id);
    assert.notEqual(b.logicalDocumentId, a.logicalDocumentId);
    assert.deepEqual(b.data, a.data);
    assert.deepEqual(b.fieldEvidence, a.fieldEvidence);
    assert.deepEqual(record.packagePages.map(p => [p.page, p.text, p.sourceHash]), before.packagePages.map(p => [p.page, p.text, p.sourceHash]));
  }
  const current = f.auditor.repo.getCase(imported.case_id);
  assert.equal(current.policy.effective_date, f.broker.repo.getCase(f.item.case_id).policy.effective_date);
  assert.equal(f.auditor.repo.signedEvidenceStillValid(current), true);
  assert(after.some(r => r.id === current.signed_document_id && r.logicalDocuments.some(s => s.id === current.signed_logical_document_id)));
  for (const field of current.field_sources ?? []) for (const value of field.values ?? []) if (value.documentId) {
    const r = after.find(r => r.id === value.documentId); assert(r, 'Case field points to imported Document');
    if (value.logicalDocumentId) assert(r.logicalDocuments.some(s => s.id === value.logicalDocumentId));
  }
});

for (const mode of ['correct', 'missing', 'changed_with_hash', 'changed_missing_hash', 'page_hash_only', 'old_revision']) {
  test(`HASH_PATH: ${mode} active -> authoritative Intake -> export -> validate -> formal import`, async t => {
    const f = await fixture(t), extra = await analyze('application', 'EXTRA');
    f.broker.repo.saveDocument(f.item.case_id, extra, bytes('application'), 'extra.pdf');
    const stored = f.broker.db.prepare('SELECT record_json FROM documents WHERE id=?').get('EXTRA');
    const record = JSON.parse(stored.record_json);
    if (['missing', 'changed_missing_hash', 'page_hash_only'].includes(mode)) delete record.sourceHash;
    if (mode === 'changed_missing_hash') for (const page of record.packagePages) delete page.sourceHash;
    if (mode === 'old_revision') record.parsedSources[0].sourceRevision = 'obsolete-section-revision';
    f.broker.db.prepare('UPDATE documents SET record_json=? WHERE id=?').run(JSON.stringify(record), 'EXTRA');
    if (['changed_with_hash', 'changed_missing_hash', 'page_hash_only'].includes(mode)) {
      const lines = gold('application').pages[0].lines.map(line => line.replace('2020-06-01', '2010-02-02'));
      writeFileSync(f.broker.repo.documentPath('EXTRA').path, makePdf([{ lines }]));
      const changed = await nodePdfAdapter.open(new File([readFileSync(f.broker.repo.documentPath('EXTRA').path)], 'changed.pdf'));
      try { assert.match(await changed.embeddedText(1), /2010-02-02/); assert.doesNotMatch(await changed.embeddedText(1), /2020-06-01/); }
      finally { await changed.close(); }
    }
    const records = f.broker.repo.listDocuments(f.item.case_id), loaded = records.find(r => r.id === 'EXTRA');
    const outcome = { mode, persistedHash: record.sourceHash ?? null, actualHash: sha(readFileSync(f.broker.repo.documentPath('EXTRA').path)),
      active: activeParsedSources(loaded).length > 0, uiVerified: 'NOT TESTED (no browser)', intake: authoritativeIntake(f.broker.repo.getCase(f.item.case_id), records).passed };
    try {
      const pkg = exporter(f); outcome.export = true;
      f.auditor.service.validateArchive(pkg.archive); outcome.validate = true;
      const result = f.auditor.service.importArchive(pkg.archive); outcome.import = result.imported;
      const imported = f.auditor.repo.listDocuments(result.case_id).find(r => r.sourceHash === outcome.actualHash && r.originalFileName === 'extra.pdf');
      outcome.importedOldValue = imported && activeParsedSources(imported)[0]?.data.propertyInsuredSince;
    } catch (error) { outcome.blocker = { status: error.status, message: error.message }; }
    t.diagnostic(JSON.stringify(outcome));
    if (mode === 'changed_with_hash') { assert.equal(outcome.active, false); assert.notEqual(outcome.import, true); }
    else if (mode === 'old_revision') { assert.equal(outcome.active, false); assert.equal(outcome.importedOldValue, undefined); }
    else if (['missing', 'changed_missing_hash', 'page_hash_only'].includes(mode)) {
      assert.equal(outcome.active, false, 'Legacy extraction without a file baseline is historical, even when bytes appear unchanged');
      assert.equal(loaded.staleExtraction, true);
      assert.equal(outcome.blocker?.status, 409);
      assert.match(outcome.blocker?.message ?? '', /Re-extract the current original/);
      assert.notEqual(outcome.import, true);
      assert.deepEqual(loaded.parsedSources, record.parsedSources, 'Keep historical parsed values');
    } else assert.equal(outcome.import, true);
  });
}

async function dashRecord() {
  const pack = 'tests/fixtures/browser-acceptance-20261015/BrokerDesk_Synthetic_Test_Pack/';
  const expected = JSON.parse(readFileSync(pack + 'expected/expected-results.json'));
  const name = '04_dash_two_reports_text.pdf', data = readFileSync(pack + 'fixtures/' + name);
  assert.equal(sha(data), expected.fixtures.find(f => f.file === 'fixtures/' + name).sha256);
  const record = await analyzePdfPackage({ id: 'DASH', fileName: name, mimeType: 'application/pdf', size: data.length,
    documentType: 'OTHER', classification: { documentType: 'OTHER', confidence: 0, reason: 'Not analyzed' }, state: 'UPLOADED' },
  new File([data], name, { type: 'application/pdf' }), nodePdfAdapter, noOcr, { maxOcrBytes: 8 * 1024 * 1024 });
  return { record, data, expected };
}

test('EVENT_RECORD_ROUND_TRIP: six-page DASH dates/amounts/party semantics and mapped Document/Section evidence', async t => {
  const f = await fixture(t), { record, data, expected } = await dashRecord();
  assert.equal(record.packagePages.length, 6);
  assert.deepEqual(record.logicalDocuments.map(s => [s.startPage, s.endPage]), [[1, 3], [4, 6]]);
  for (const [i, source] of record.parsedSources.entries()) {
    const rows = claimRows(source), g = expected.claims_expected[i];
    assert.equal(rows.length, 1);
    const c = normalizedClaim(source, rows[0], 0);
    assert.equal(c.claim_number, g.claimId); assert.equal(c.loss_date, g.lossDate);
    assert.equal(c.loss_amount, i ? g.reportedThirdPartyRecordLoss : g.reportedLoss);
    assert.equal(c.at_fault_percent, i ? g.subjectFaultPercent : g.faultPercent);
    assert.equal(c.party_role, i ? g.subjectPartyRole : g.partyRole);
    assert.equal(source.fieldEvidence.claims[0].page, i ? 6 : 3);
    assert.equal(source.data.reportedClaimCount, undefined, 'No fabricated report-wide total');
  }
  f.broker.repo.saveDocument(f.item.case_id, record, data, record.fileName);
  const persisted = f.broker.repo.listDocuments(f.item.case_id).find(r => r.id === record.id);
  const next = reconcileDocumentsIntoCase(f.broker.repo.getCase(f.item.case_id), f.broker.repo.listDocuments(f.item.case_id));
  assert.equal(next.claims.length, 2);
  // DASH events belong to Auto subjects, not this HAB fixture. Do not fabricate
  // subject confirmation or suppress Intake blockers to make a Case round-trip pass.
  const intake = authoritativeIntake(next, f.broker.repo.listDocuments(f.item.case_id));
  assert.equal(intake.passed, false);
  assert(intake.blockers.some(b => b.code === 'SOURCE_CONFLICT'));
  t.diagnostic('Case event closure NOT TESTED: reconciled DASH subjects are unconfirmed (SOURCE_CONFLICT). The following round-trip covers parsed attachment evidence only.');
  const pkg = exporter(f), result = f.auditor.service.importArchive(pkg.archive);
  const imported = f.auditor.repo.listDocuments(result.case_id).find(r => r.sourceHash === sha(data));
  assert(imported); assert.deepEqual(readFileSync(f.auditor.repo.documentPath(imported.id).path), data);
  for (const [i, source] of imported.parsedSources.entries()) {
    assert.equal(source.documentId, imported.id);
    // Repository sorts same-timestamp sections by freshly generated ID, not page.
    // Compare stable physical ranges, never array position across remapped IDs.
    const section = imported.logicalDocuments.find(s => s.id === source.logicalDocumentId);
    assert(section); assert.equal(section.physicalFileId, imported.id);
    assert.deepEqual([section.startPage, section.endPage], i ? [4, 6] : [1, 3]);
    assert.deepEqual(source.data, persisted.parsedSources[i].data);
    assert.deepEqual(source.fieldEvidence, persisted.parsedSources[i].fieldEvidence);
  }
  assert.equal(f.auditor.repo.getCase(result.case_id).claims.length, 0, 'Unconfirmed Auto claims were not added to the HAB Case');
});

test('NATIVE_PROVENANCE: DASH licence field retains an actual physical page', async () => {
  const { record } = await dashRecord();
  for (const [i, source] of record.parsedSources.entries()) {
    assert(source.fieldEvidence.licenceNumber?.some(e => e.page === (i ? 4 : 1)),
      JSON.stringify({ report: i, expectedPage: i ? 4 : 1, actual: source.fieldEvidence.licenceNumber }));
  }
});
