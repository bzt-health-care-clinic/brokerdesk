// Source-authored replacement fixtures. No customer documents or parser output.
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createCanvas} from '@napi-rs/canvas';
import {makePdf} from './p0-v1-pdf.mjs';
const out='tests/fixtures/repro';
mkdirSync(out+'/fixtures',{recursive:true});mkdirSync(out+'/expected',{recursive:true});
const expected=JSON.parse(readFileSync('tests/fixtures/browser-acceptance-20261015/BrokerDesk_Synthetic_Test_Pack/expected/expected-results.json'));
const header=['BROKERDESK SYNTHETIC TEST ONLY','NOT VALID FOR INSURANCE'];
const pages=expected.test_subjects.flatMap((subject,i)=>{
 const claim=expected.claims_expected[i],id=claim.reportId;
 const common=['DASH AutoPlus','Report ID: '+id,...header];
 return [
 {lines:[...common,'Report Date: 2026-10-01','Report Subject: '+subject.name,'Licence Number: '+subject.licence,'Page 1 of 3']},
 {lines:[...common,'Policy History','Policy Number: SYN-POLICY-'+i,'Page 2 of 3']},
 {lines:[...common,'Claims History','Claim Number: '+claim.claimId,'Date of Loss: '+claim.lossDate,
 'Loss Amount: '+(i?claim.reportedThirdPartyRecordLoss:claim.reportedLoss),
 'Party Role: '+(i?'Third Party':'First Party'),'Record Perspective: '+(i?'Third Party':'First Party'),
 'First Party At-Fault: '+(i?'Unknown':'0%'),'Third Party At-Fault: '+(i?'100%':'Unknown'),
 'Fault: '+(i?'100%':'0%'),'Page 3 of 3']}
 ];
});
const name='04_dash_two_reports_text.pdf',bytes=makePdf(pages);
writeFileSync(out+'/fixtures/'+name,bytes);
expected.fixtures=[{file:'fixtures/'+name,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length,pages:6}];
expected.status='SOURCE_GENERATED_REPLACEMENT_NOT_ORIGINAL_ARCHIVE';
expected.notes.push('This is a newly authored synthetic replacement; original archive byte identity and old browser-pack acceptance are not claimed.');
writeFileSync(out+'/expected/expected-results.json',JSON.stringify(expected,null,2)+'\n');
for(const rotated of [false,true]){
 const canvas=createCanvas(1600,900),ctx=canvas.getContext('2d');
 ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
 ctx.save();if(rotated){ctx.translate(1600,0);ctx.rotate(Math.PI/2);}
 ctx.fillStyle='black';ctx.font='48px Arial';
 ['BROKERDESK SYNTHETIC TEST ONLY','Ownership demonstration','VIN: ZZZTESTA0T0000001','NOT VALID FOR INSURANCE'].forEach((line,i)=>ctx.fillText(line,60,120+i*120));
 ctx.restore();writeFileSync('tests/synthetic-ownership'+(rotated?'-rotated':'')+'.png',canvas.toBuffer('image/png'));
}
