import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {makePdf} from './helpers/p0-v1-pdf.mjs';
import {openDatabase} from '../local-server/database.mjs';
import {resolveDataPaths} from '../local-server/paths.mjs';
import {LocalRepositories} from '../local-server/repositories.mjs';
import {createBlankHabCase} from '../lib/case-factories.ts';
import {extractImmutablePdfBytes} from '../local-server/saved-document-extraction.mjs';
import {compareSavedHabPdf} from '../local-server/compare-saved-hab-pdf.mjs';

const {pages:[{lines}]} = JSON.parse(readFileSync(new URL('./fixtures/p0-v1/application.gold.json', import.meta.url)));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const id = 'SYNTHETIC-LEGACY-CHECK';
const field = 'propertyInsuredSince';
const original = makePdf([{lines}]);
const changed = lines.map(line => line.replace('2020-06-01', '2010-02-02'));

const examples = [
  ['re-stamped checksum hides an outdated extracted date', [{lines:changed}], 'REVIEW_DIFFERENCE'],
  ['same extracted date on a different physical page', [{lines:[]}, {lines}], 'REVIEW_DIFFERENCE'],
  ['matching field is not provenance or approval', [{lines}], 'NO_DIFFERENCE_IN_CHECKED_FIELDS'],
  ['missing field is not an authoritative difference', [{lines:lines.filter(line => !line.startsWith('Property Insured Since:'))}], 'NO_DIFFERENCE_IN_CHECKED_FIELDS'],
  ['scan is not checked through native text', [{lines,scan:true}], 'UNVERIFIED'],
];

for (const [name, pages, expected] of examples) test(name, async t => {
  const root = mkdtempSync(join(tmpdir(), 'brokerdesk-compare-'));
  assert.equal(join(tmpdir(), root.split(/[\\/]/).at(-1)), root);
  const paths = resolveDataPaths({...process.env, BROKERDESK_DATA_DIR:root});
  const db = openDatabase(paths.database), repo = new LocalRepositories(db,paths), item = createBlankHabCase();
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}); });
  repo.upsertCase({case:item},'CREATE_CASE');
  const {analysis} = await extractImmutablePdfBytes(original,id);
  assert.equal(analysis.parsedSources[0].data[field], '2020-06-01');
  repo.saveDocument(item.case_id,analysis,original,'synthetic.pdf');
  const saved = repo.documentPath(id), bytes = makePdf(pages);
  writeFileSync(saved.path,bytes);
  // Model a pre-existing, now indistinguishable, legacy stamp.
  const historical = {...JSON.parse(saved.row.record_json), sourceHash:sha(bytes)};
  db.prepare('UPDATE documents SET record_json=? WHERE id=?').run(JSON.stringify(historical),id);
  const snapshot = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(({name}) => [name, db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]);
  const before = snapshot();
  const wrongCase = await compareSavedHabPdf(repo,'OTHER-SYNTHETIC-CASE',id);
  assert.equal(wrongCase.reason, 'DOCUMENT_NOT_FOUND');
  const result = await compareSavedHabPdf(repo,item.case_id,id);
  assert.equal(result.status, expected, JSON.stringify(result));
  assert.equal(result.historical_provenance_verified,false);
  assert.equal(result.business_evidence_eligible,false);
  assert.equal(result.execution_authorized,false);
  if (expected === 'REVIEW_DIFFERENCE') {
    const pageChanged = pages.length === 2;
    assert.equal(result.stored_hash_status, 'MATCH');
    assert.deepEqual(result.differences.find(d => d.field === field), {
      field, previous_page:1, current_page:pageChanged ? 2 : 1,
      value_changed:!pageChanged, source_page_changed:pageChanged,
    });
  }
  if (name.startsWith('missing')) assert(result.unchecked_fields.includes(field));
  if (name.startsWith('scan')) assert.equal(result.reason,'NO_COMPARABLE_CURRENT_NATIVE_TEXT');
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(readFileSync(saved.path),bytes);
});
