import test from 'node:test';
import assert from 'node:assert/strict';
import {parserFor} from '../lib/document-ingestion.ts';
import {createBlankCaseForType} from '../lib/new-case.ts';
import {reconcileDocumentsIntoCase} from '../lib/reconciliation.ts';
import {runRules} from '../lib/rule-engine.ts';
import {evaluateIntakeProfile} from '../lib/intake-profile.ts';

const block=(text,x,y,width=text.length*4)=>({text,confidence:.99,boundingBox:{x,y,width,height:8}});
const page=(page,blocks)=>({page,pageNumber:page,width:600,height:800,text:blocks.map(x=>x.text).join('\n'),blocks,confidence:.99});
const parse=(type,pages)=>parserFor(type).parse({pages,text:pages.map(x=>x.text).join('\n'),metadata:{fileId:type},confidence:.99});
const full=street=>street+', TESTVILLE, ON A1A1A1';
const app=(n,risk,count)=>page(n,[
  block('HABITATIONAL INSURANCE APPLICATION',157,22,226),block('POLICY PERIOD',38,44,100),
  block('EFFECTIVE DATE',21,60,44),block('2026/12/11',70,62,52),block('RISK ADDRESS',38,98,74),
  block('ADDRESS',21,115,32),block(risk,62,115,100),block('CITY,',385,115,30),
  block('TESTVILLE',420,115,56),block('A1A1A1',530,117,40),block('RATING INFORMATION',38,140,120),
  block('Number of Mortgages',35,210,83),...(count===null?[]:[block(String(count),135,210,8)]),
  block('17',135,222,8)
]);
const quote=(n,risk,count)=>page(n,[
  block('Primary Dwelling - Homeowners',20,20),block('Dwelling Information',20,40),
  block(full(risk),34,67,134),block('Risk Address',34,80),block(String(count),192,67,8),block('Number of Mortgages',192,80)
]);
const inline=(n,...lines)=>page(n,lines.map((line,i)=>block(line,20,24+i*25)));

test('HAB quote and signed application retain mortgage counts per separate risk with original pages',async()=>{
  const q=await parse('HAB_QUOTE',[quote(2,'15 Mock Birch Road',1),quote(3,'46 Mock Oak Street',2)]);
  // Inverse file order must not change location-to-count assignment.
  const a=await parse('HAB_APPLICATION',[app(4,'46 Mock Oak Street',1),app(5,'15 Mock Birch Road',1)]);
  const details=s=>s.entities.map(e=>[e.data.riskAddress,e.data.numberOfMortgages,e.fieldEvidence.numberOfMortgages[0].page]);
  assert.deepEqual(details(q),[[full('15 Mock Birch Road'),1,2],[full('46 Mock Oak Street'),2,3]]);
  assert.deepEqual(details(a),[[full('46 Mock Oak Street'),1,4],[full('15 Mock Birch Road'),1,5]]);
  assert.equal(a.data.effectiveDate,'2026-12-11');
  assert.equal(a.fieldEvidence.effectiveDate[0].page,4);
});
test('explicit zero stays numeric; blank application and unrelated adjacent rows are not zero',async()=>{
  const risk=full('46 Mock Oak Street');
  const q=await parse('HAB_QUOTE',[inline(3,'Quote Information','Mailing Address: 10 Mail Lane','Risk Address: '+risk,'Number of Mortgages: 0')]);
  assert.equal(q.entities[0].data.riskAddress,risk);
  assert.equal(q.entities[0].data.numberOfMortgages,0);
  assert.equal(q.entities[0].fieldEvidence.numberOfMortgages[0].page,3);
  for(const count of [null,'0-1']) {
    const a=await parse('HAB_APPLICATION',[app(5,'46 Mock Oak Street',count)]);
    assert.equal(a.entities[0].data.numberOfMortgages,undefined);
  }
  const a=await parse('HAB_APPLICATION',[app(5,'46 Mock Oak Street',0)]);
  assert.equal(a.entities[0].data.numberOfMortgages,0);
});
test('inline fallback cannot pair across pages or choose between two risks',async()=>{
  const first='Risk Address: '+full('46 Mock Oak Street'),second='Risk Address: '+full('98 Mock Pine Lane');
  for(const pages of [[inline(1,first),inline(2,'Number of Mortgages: 0')],[inline(1,first,second,'Number of Mortgages: 0')],[inline(1,'Mailing Address: 10 Mail Lane','Number of Mortgages: 0')]]) {
    const q=await parse('HAB_QUOTE',pages);
    assert.equal(q.data.numberOfMortgages,undefined);
    assert.ok(!q.entities?.some(e=>e.data.numberOfMortgages!==undefined));
  }
});
test('a HAB application cannot substitute for a missing home quote',()=>{
  const c=createBlankCaseForType('HAB');
  const res=evaluateIntakeProfile(c,[{id:'app',documentType:'HAB_APPLICATION',sourceHash:'source',classification:{documentType:'HAB_APPLICATION',confidence:1},logicalDocuments:[{id:'app-sec',physicalFileId:'app',documentType:'HAB_APPLICATION',presenceStatus:'FOUND',startPage:1,endPage:1}]}]);
  assert.ok(res.blockers.some(x=>/HAB Quote/.test(x.message)));
});

test('mortgage reconciliation compares the selected risk, not another location, and never applies one-sided zero',async()=>{
  const c=createBlankCaseForType('HAB');
  c.habitational_risk.risk_address=full('46 Mock Oak Street');
  const docs=async(q,a)=>Promise.all([['HAB_QUOTE',q],['HAB_APPLICATION',a]].map(async ([type,pages])=>({id:type,documentType:type,parsed:await parse(type,pages)})));
  const selectedField=item=>item.field_sources.find(f=>f.canonicalField==='numberOfMortgages'&&f.subjectId===item.habitational_risk.id);
  const matched=await docs([quote(2,'46 Mock Oak Street',0)],[app(3,'46 Mock Oak Street',0)]);
  const a=reconcileDocumentsIntoCase(c,matched);
  assert.equal(selectedField(a).status,'matched');assert.equal(a.mortgage.number_of_mortgages,0);
  const blank=await docs([quote(2,'46 Mock Oak Street',0)],[app(3,'46 Mock Oak Street',null)]);
  const b=reconcileDocumentsIntoCase(a,blank);
  assert.equal(selectedField(b).status,'missing');assert.equal(b.mortgage.number_of_mortgages,null);
  const mismatch=await docs([quote(2,'15 Mock Birch Road',1),quote(3,'46 Mock Oak Street',2)],[app(4,'46 Mock Oak Street',1),app(5,'15 Mock Birch Road',1)]);
  const cc=reconcileDocumentsIntoCase(c,mismatch);
  assert.equal(selectedField(cc).status,'conflict');
  assert.deepEqual(selectedField(cc).values.map(v=>v.value),[2,1]);
  assert.equal(cc.mortgage.number_of_mortgages,null);
});

test('a matched primary risk never masks a secondary mortgage conflict or transfers the secondary count',async()=>{
  const c=createBlankCaseForType('HAB');
  c.habitational_risk.risk_address=full('15 Mock Birch Road');
  const q=await parse('HAB_QUOTE',[quote(2,'15 Mock Birch Road',1),quote(3,'46 Mock Oak Street',2)]);
  const a=await parse('HAB_APPLICATION',[app(4,'46 Mock Oak Street',1),app(5,'15 Mock Birch Road',1)]);
  const qRecord={id:'HAB_QUOTE',documentType:'HAB_QUOTE',parsed:q};
  const aRecord={id:'HAB_APPLICATION',documentType:'HAB_APPLICATION',parsed:a};
  const next=reconcileDocumentsIntoCase(c,[qRecord,aRecord]);
  assert.equal(next.mortgage.number_of_mortgages,1);
  const secondary=next.field_sources.find(f=>f.comparisonRiskAddress===full('46 Mock Oak Street'));
  assert.equal(secondary?.status,'conflict');
  assert.equal(secondary.resolved_value,null);
  assert.equal(secondary.subjectId,undefined);
  assert.deepEqual(secondary.appliedTargets,[]);
  assert.deepEqual(secondary.values.map(v=>[v.value,v.evidence[0].page]),[[2,3],[1,4]]);
  const notices=runRules(next).filter(x=>/46 MOCK OAK STREET|46 Mock Oak Street/.test(x.message)&&/mortgage count/i.test(x.message));
  assert.equal(notices.length,1);
  assert.equal(notices[0].code,'SOURCE_CONFLICT');
  assert.equal(notices[0].field,undefined);
  const removed=reconcileDocumentsIntoCase(next,[]);
  assert.ok(!removed.field_sources.some(f=>f.comparisonRiskAddress));
});
test('secondary risks respect unit identity, postal spacing, and one-sided zero',async()=>{
  const c=createBlankCaseForType('HAB');
  c.habitational_risk.risk_address=full('15 Mock Birch Road');
  const addr=(unit,postal='A1A1A1')=>'46 Mock Oak Street Unit '+unit+', TESTVILLE, ON '+postal;
  const withCount=(n,name,count)=>inline(n,'Risk Address: '+name,...(count===null?[]:['Number of Mortgages: '+count]));
  const q=await parse('HAB_QUOTE',[withCount(2,addr(1),0),withCount(3,addr(2),3)]);
  const a=await parse('HAB_APPLICATION',[withCount(5,addr(2,'A1A 1A1'),3),withCount(6,addr(1),null)]);
  const next=reconcileDocumentsIntoCase(c,[{id:'HAB_QUOTE',documentType:'HAB_QUOTE',parsed:q},{id:'HAB_APPLICATION',documentType:'HAB_APPLICATION',parsed:a}]);
  const trace=next.field_sources.filter(f=>f.comparisonRiskAddress);
  assert.deepEqual(trace.map(f=>[f.comparisonRiskAddress,f.status,f.values.map(v=>v.value)]),[[addr(1),'missing',[0]],[addr(2),'matched',[3,3]]]);
  assert.equal(next.mortgage.number_of_mortgages,null);
  const warning=runRules(next).filter(x=>x.message.includes('Oak Street Unit')&&/mortgage count/i.test(x.message));
  assert.equal(warning.length,1);
  assert.match(warning[0].message,/Unit 1.*missing/i);
});

test('three risks keep an unscoped lender and a blank signed count pending', async () => {
  const addresses = ['15 Mock Birch Road', '46 Mock Oak Street', '78 Mock Pine Lane'].map(full);
  const risk = (page, i, count) => inline(page, 'Risk Address: ' + addresses[i],
    ...(count === null ? [] : ['Number of Mortgages: ' + count]));
  const q = await parse('HAB_QUOTE', [risk(1,0,0),risk(2,1,1),risk(3,2,0),
    inline(4, 'Mortgagee: Synthetic Unassigned Lender')]);
  const a = await parse('HAB_APPLICATION', [risk(1,2,0),risk(2,0,0),risk(3,1,null)]);
  const c = createBlankCaseForType('HAB');
  c.habitational_risk.risk_address = addresses[0];
  const next = reconcileDocumentsIntoCase(c, [q,a].map((parsed,i) => ({
    id: ['HAB_QUOTE','HAB_APPLICATION'][i], documentType: ['HAB_QUOTE','HAB_APPLICATION'][i], parsed
  })));
  assert.equal(next.mortgage.number_of_mortgages, 0);
  assert.deepEqual(next.field_sources.filter(f=>f.comparisonRiskAddress).map(f=>
    [f.comparisonRiskAddress,f.status,f.values.map(v=>v.value)]),
    [[addresses[1],'missing',[1]],[addresses[2],'matched',[0,0]]]);
  // When the signed form omits the entire third property, its quote zero still needs review.
  const shorter = await parse('HAB_APPLICATION', [risk(1,0,0),risk(2,1,1)]);
  const missing = reconcileDocumentsIntoCase(c, [q,shorter].map(parsed => ({
    id: parsed.documentType, documentType: parsed.documentType, parsed
  })));
  const third = missing.field_sources.find(field=>field.comparisonRiskAddress===addresses[2]);
  assert.equal(third?.status, 'missing');
  assert.deepEqual(third.values.map(row=>[row.documentId,row.value,row.evidence[0].page]), [['HAB_QUOTE',0,3]]);
  const lender = next.field_sources.find(f=>f.canonicalField === 'mortgagee');
  assert.equal(lender.values[0].evidence[0].page, 4);
  assert.equal(lender.associationReview, true);
  assert.deepEqual(lender.appliedTargets, []);
  assert.ok(!next.mortgage.mortgagees.some(row=>row.name === 'Synthetic Unassigned Lender'));
});

test('secondary risks with both counts blank still need review; incomplete civic identity is never paired',async()=>{
  const c=createBlankCaseForType('HAB');
  c.habitational_risk.risk_address=full('15 Mock Birch Road');
  const risk=full('46 Mock Oak Street');
  const q=await parse('HAB_QUOTE',[inline(2,'Risk Address: '+risk),inline(3,'Risk Address: 98 Mock Pine Lane','Number of Mortgages: 0')]);
  const a=await parse('HAB_APPLICATION',[inline(5,'Risk Address: '+risk),inline(6,'Risk Address: 98 Mock Pine Lane','Number of Mortgages: 0')]);
  const next=reconcileDocumentsIntoCase(c,[{id:'HAB_QUOTE',documentType:'HAB_QUOTE',parsed:q},{id:'HAB_APPLICATION',documentType:'HAB_APPLICATION',parsed:a}]);
  assert.deepEqual(next.field_sources.filter(f=>f.comparisonRiskAddress).map(f=>[f.comparisonRiskAddress,f.status,f.values.length]),[[risk,'missing',0]]);
  assert.ok(runRules(next).some(x=>x.message.startsWith(risk)&&/missing/.test(x.message)));
});

test('Applied quote reads vertical Primary and Secondary headings independently on the same page',async()=>{
  const q=await parse('HAB_QUOTE',[page(2,[
    ...quote(2,'15 Mock Birch Road',1).blocks,
    ...quote(2,'46 Mock Oak Street',2).blocks.map(b=>({...b,text:b.text.replace(/^Primary Dwelling/,'Secondary Dwelling'),boundingBox:{...b.boundingBox,y:b.boundingBox.y+165}})),
  ])]);
  assert.deepEqual(q.entities.map(e=>[e.data.riskAddress,e.data.numberOfMortgages,e.fieldEvidence.numberOfMortgages[0].page]),
    [[full('15 Mock Birch Road'),1,2],[full('46 Mock Oak Street'),2,2]]);
});
test('Applied quote with side-by-side dwelling headings does not pair an address with the other column',async()=>{
  const q=await parse('HAB_QUOTE',[page(3,[
    ...quote(3,'15 Mock Birch Road',1).blocks,
    ...quote(3,'46 Mock Oak Street',2).blocks.map(b=>({...b, boundingBox:{...b.boundingBox,x:b.boundingBox.x+260}})),
  ])]);
  assert.ok(!q.entities?.some(e=>e.data.numberOfMortgages!==undefined));
  assert.ok(q.warnings.some(w=>w.field==='numberOfMortgages'&&/physical page 3/.test(w.message)));
});
test('known quote format withholds nonsense mortgage counts, retaining the original evidence',async()=>{
  for(const n of ['1.5','$2','2 km','1,0','100']){
    const q=await parse('HAB_QUOTE',[quote(3,'15 Mock Birch Road',n)]);
    assert.equal(q.entities[0].data.numberOfMortgages,undefined,n);
    assert.equal(q.entities[0].fieldEvidence.numberOfMortgages[0].page,3,n);
  }
});
test('signed CSIO with two risk headers needs manual review, even if only one count is printed',async()=>{
  const second=app(2,'46 Mock Oak Street',null).blocks.filter(b=>b.boundingBox.y>=98).map(b=>({...b,boundingBox:{...b.boundingBox,y:b.boundingBox.y+270}}));
  const a=await parse('HAB_APPLICATION',[page(2,[...app(2,'15 Mock Birch Road',1).blocks,...second])]);
  assert.ok(!a.entities?.some(e=>e.data.numberOfMortgages!==undefined));
  assert.ok(a.warnings.some(w=>/Several property locations share physical page 2/.test(w.message)));
});
test('mortgage identity preserves meaningful unit punctuation and does not auto-apply a street-only match',async()=>{
  const c=createBlankCaseForType('HAB');
  const match='15 Mock Birch Road';
  c.habitational_risk.risk_address=match;
  const addr1=full('46 Mock Oak Street Unit A-1');
  const addr2=full('46 Mock Oak Street Unit A 1');
  const withCount=(n,addr,count)=>inline(n,'Risk Address: '+addr,'Number of Mortgages: '+count);
  const q=await parse('HAB_QUOTE',[withCount(1,match,1),withCount(2,addr1,0)]);
  const a=await parse('HAB_APPLICATION',[withCount(1,match,1),withCount(2,addr2,0)]);
  const next=reconcileDocumentsIntoCase(c,[{id:'HAB_QUOTE',documentType:'HAB_QUOTE',parsed:q},{id:'HAB_APPLICATION',documentType:'HAB_APPLICATION',parsed:a}]);
  assert.equal(next.mortgage.number_of_mortgages,null);
  assert.deepEqual(next.field_sources.filter(f=>f.comparisonRiskAddress).map(f=>[f.comparisonRiskAddress,f.status]),[[addr1,'missing'],[addr2,'missing']]);
});
