import test from 'node:test';import assert from 'node:assert/strict';
import {signingRecordReminder} from '../lib/signing-record-reminder.ts';
import {signerBlock,signingGapRecord} from './helpers/signing-gap.mjs';
import {makePdf} from './helpers/p0-v1-pdf.mjs';
import{mkdtempSync,realpathSync,readFileSync,rmSync}from'node:fs';import{tmpdir}from'node:os';import{join,dirname,basename}from'node:path';
import{openDatabase}from'../local-server/database.mjs';import{resolveDataPaths}from'../local-server/paths.mjs';import{LocalRepositories}from'../local-server/repositories.mjs';import{createBlankHabCase}from'../lib/case-factories.ts';import{extractSavedDocument}from'../local-server/saved-document-extraction.mjs';

test('ambiguous full signer block after View History is manual, never a silently complete undercount',()=>{
 const input=signingGapRecord({ambiguous:true}),before=JSON.stringify(input),result=signingRecordReminder(input);
 assert.equal(result.status,'MANUAL');assert.equal(result.count,undefined);assert.equal(JSON.stringify(input),before);
 const hiddenConflict=signingRecordReminder(signingGapRecord({ambiguous:true,secondCode:'P1',secondAt:'2026-12-01 09:00'}));assert.equal(hiddenConflict.status,'MANUAL');assert.equal(hiddenConflict.count,undefined);
});
test('explicit signer boundary remains two; duplicate/initial/view history cannot invent another party',()=>{
 const regular=signingRecordReminder(signingGapRecord());assert.equal(regular.status,'OBSERVED');assert.equal(regular.count,2);assert.deepEqual(regular.pages,[2]);
 for(const edit of [{secondCode:'P1'},{secondType:'Initial'}]){const result=signingRecordReminder(signingGapRecord({ambiguous:true,...edit}));assert.equal(result.status,'OBSERVED');assert.equal(result.count,1);}
});
test('same party code with conflicting event evidence remains unverified rather than counted twice',()=>{
 const input=signingGapRecord();input.packagePages[0].text+='\nSigner Information\n'+signerBlock('P1','2026-12-01 09:00');const result=signingRecordReminder(input);assert.equal(result.status,'MANUAL');assert.equal(result.count,undefined);
});
test('real saved-PDF text entry preserves physical page and ambiguous original text without a signing conclusion',async()=>{
 const input=signingGapRecord({ambiguous:true}),bytes=makePdf([{lines:['SYNTHETIC APPLICATION ONLY']},{lines:input.packagePages[0].text.split('\n')}]);
 const root=realpathSync(mkdtempSync(join(tmpdir(),'bd-signing-saved-'))),paths=resolveDataPaths({BROKERDESK_DATA_DIR:root}),db=openDatabase(paths.database),repo=new LocalRepositories(db,paths);
 try{const item=createBlankHabCase();repo.upsertCase({case:item},'CREATE_CASE');repo.saveDocument(item.case_id,{id:input.id,fileName:input.fileName,mimeType:'application/pdf',documentType:'HAB_APPLICATION',state:'UPLOADED',classification:input.classification},bytes,input.fileName);
  const before=JSON.stringify([repo.getCase(item.case_id),repo.getDocument(input.id),db.prepare('SELECT count(*) AS n FROM audit_events').get().n]);
  const result=await extractSavedDocument(repo,item.case_id,input.id),pages=result.analysis.packagePages;assert(pages[1].text.includes('P2'));assert.equal(pages[1].page,2);
  const actual={...repo.listDocuments(item.case_id)[0],packagePages:pages};assert.equal(signingRecordReminder(actual).status,'MANUAL');
  assert.equal(JSON.stringify([repo.getCase(item.case_id),repo.getDocument(input.id),db.prepare('SELECT count(*) AS n FROM audit_events').get().n]),before);assert.deepEqual(readFileSync(repo.documentPath(input.id).path),bytes);assert.equal(repo.getCase(item.case_id).signed,false);
 }finally{db.close();assert.equal(dirname(root),realpathSync(tmpdir()));assert(basename(root).startsWith('bd-signing-saved-'));rmSync(root,{recursive:true,force:true});}
});
