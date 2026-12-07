// Fully fictitious, source-authored A-E replacements. No original PDF is read.
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createCanvas} from '@napi-rs/canvas';
import {makePdf} from './p0-v1-pdf.mjs';
const old='tests/fixtures/browser-acceptance-20261015/BrokerDesk_Synthetic_Test_Pack/expected/';
const expected=JSON.parse(readFileSync(old+'expected-results.json'));
const ground=JSON.parse(readFileSync(old+'ownership_ground_truth.json'));
const output='tests/fixtures/browser-repro';
mkdirSync(output+'/fixtures',{recursive:true});mkdirSync(output+'/expected',{recursive:true});
const warning=['BROKERDESK SYNTHETIC TEST ONLY','NOT VALID FOR INSURANCE OR IDENTIFICATION'];
const quote={lines:['Auto Quote',...warning,'Named Insured: ALPHA, TEST','Insurance Company: SYNTHETIC INSURER','Quote Number: SYN-Q-AUTO-001','Effective Date: 2026-10-01','Risk Address: 100 TEST FIXTURE LANE, EXAMPLEVILLE, ON, A1A 1A1']};
const app={lines:['Auto Application',...warning,'Named Insured: ALPHA, TEST','Quote Number: SYN-Q-AUTO-001','Effective Date: 2026-10-01','VIN: ZZZTESTA0T0000001','Signature: __________________','Page 1 of 1']};
const bos={lines:['Bill of Sale',...warning,'Purchaser: ALPHA, TEST','VIN: ZZZTESTA0T0000001','Vehicle Condition: Factory New','Purchase Date: 2026-09-28','Year: 2026','Make: TESTMOTOR','Model: DEMO A']};
function paint(ctx){ctx.fillStyle='black';for(const block of ground.blocks){const [x1,y1,x2,y2]=block.bbox_pdf_points;ctx.font=Math.max(12,(y2-y1)*1.7)+'px Arial';ctx.fillText(block.text,x1*2,y2*2);}}
const scan={scan:true,lines:[],paint};
const mvrs=expected.test_subjects.map((s,i)=>({lines:['MVR','Driver Record',...warning,'Name: '+s.name,'Licence Number: '+s.licence,'Date of Birth: '+s.dob,'Requested Date: 2026-09-01','Reply Date: '+(i?'2026-09-02':'2026-09-01'),'Class: G','Demerit Points: '+(i?3:0),'Number of Convictions: '+i,...(i?['Conviction Description: SPEEDING','Offence Date: 2025-10-30','Conviction Date: 2025-11-06']:['Conditions: REQUIRES CORRECTIVE LENSES']),'Page 1 of 1']}));
const dash=expected.test_subjects.flatMap((s,i)=>{const c=expected.claims_expected[i],common=['DASH AutoPlus','Report ID: '+c.reportId,...warning];return[
 {lines:[...common,'Report Date: 2026-10-01','Report Subject: '+s.name,'Licence Number: '+s.licence,'Page 1 of 3']},
 {lines:[...common,'Policy History','Policy Number: SYN-POLICY-'+i,'Page 2 of 3']},
 {lines:[...common,'Claims History','Claim Number: '+c.claimId,'Date of Loss: '+c.lossDate,'Loss Amount: '+(i?2200:1000),'Party Role: '+(i?'Third Party':'First Party'),'Record Perspective: '+(i?'Third Party':'First Party'),'First Party At-Fault: '+(i?'Unknown':'0%'),'Third Party At-Fault: '+(i?'100%':'Unknown'),'Fault: '+(i?'100%':'0%'),'Page 3 of 3']}
];});
const hab={lines:['HAB Application',...warning,'Named Insured: ALPHA, TEST','Effective Date: 2026-10-01','Risk Address: 100 TEST FIXTURE LANE, EXAMPLEVILLE, ON, A1A 1A1','Number of Mortgages: 1','Mortgagee: SYNTHETIC TEST LENDER','Property Insured Since: 2020-06-01','Continuously Insured Since: 2014-04-01','Occupied Since: 2020-05-20']};
const changes=[
 {lines:['Policy Change Request',...warning,'Policy Number: SYN-PCH-001','Requested Action: Payment Change','Requested Effective Date: 2026-10-01','Current Payment Plan: Monthly','Requested Payment Plan: Annual']},
 {lines:['Cancellation Request',...warning,'Policy Number: SYN-PCH-001','Requested Cancellation Effective Date: 2026-10-01','Line of Business: Auto Only','Request only; no cancellation processed']},
 {lines:['Policy Change Request',...warning,'Policy Number: SYN-PCH-001','Requested Action: Add Vehicle and Change Address','Requested Effective Date: 2026-10-01','VIN: ZZZTESTB1T0000002','Request only; review required']}
];
const specs={'01_auto_quote_text.pdf':[quote],'02_ownership_scan.pdf':[scan],'03_mvr_two_drivers_text.pdf':mvrs,'04_dash_two_reports_text.pdf':dash,'05_mixed_auto_package.pdf':[quote,app,bos,scan,...dash,...mvrs],'06_hab_mortgage_and_dates_text.pdf':[hab],'07_policy_change_requests_text.pdf':changes};
expected.fixtures=[];
for(const [name,pages]of Object.entries(specs)){const bytes=makePdf(pages);writeFileSync(output+'/fixtures/'+name,bytes);expected.fixtures.push({file:'fixtures/'+name,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length,pages:pages.length});}
const canvas=createCanvas(1224,1584),ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,1224,1584);paint(ctx);
const png=canvas.toBuffer('image/png');writeFileSync(output+'/fixtures/02_ownership_scan.png',png);expected.fixtures.push({file:'fixtures/02_ownership_scan.png',sha256:createHash('sha256').update(png).digest('hex'),bytes:png.length});
expected.status='SOURCE_GENERATED_FICTITIOUS_REPLACEMENTS';
expected.notes.push('Source-authored equivalents. Original archive byte identity is not claimed. Expected semantics are authored before parsing.');
writeFileSync(output+'/expected/expected-results.json',JSON.stringify(expected,null,2)+'\n');
writeFileSync(output+'/expected/ownership_ground_truth.json',JSON.stringify(ground,null,2)+'\n');
