import type {UploadedDocumentRecord} from './extraction-types';

// Compare displayed values only. A second, different value has no reliable precedence.
function signerFields(block:string){
 const code=block.match(/^(\S+)(?=\s+Signer Name:)/)?.[1];
 const types=new Set([...block.matchAll(/Sign Type:\s*(.*?)(?=Text Signature|Sign Type:|$)/gim)].map(m=>m[1].trim()));
 const times=new Set([...block.matchAll(/Signed At:\s*(.*?)(?=Sign Expired:|Signed At:|$)/gim)].map(m=>m[1].trim().replace(/[ \t\u00a0]+/g,' ')));
 const [type]=types,[at]=times;
 return {code,type,at,conflict:types.size>1||times.size>1,signature:types.has('Signature')};
}
/** Advisory counts from current cached embedded saved-PDF pages only. Never an attestation/date parser. */
export function signingRecordReminder(record:UploadedDocumentRecord):{status:'OBSERVED'|'MANUAL';count?:number;pages:number[];reason:string}{
 const manual=(reason:string)=>({status:'MANUAL' as const,pages:[],reason});
 if(!record.sourceHash||record.currentSourceHash!==record.sourceHash||record.staleExtraction)return manual('Current saved source is unavailable or changed.');
 const pages=record.packagePages??[];
 if(!pages.length||pages.some(p=>p.extractionProvider!=='embedded_pdf_text'||p.extractionStatus!=='COMPLETE'))return manual('Scanned, incomplete or unreadable file: inspect the original manually.');
 const hiddenHistory:string[]=[];
 const texts=pages.map(p=>(p.text??'').replace(/View History[\s\S]*?(?=Signer Information|$)/gi,history=>{hiddenHistory.push(history);return '';}));
 const ids=texts.flatMap(t=>[...t.matchAll(/Document ID:\s*([^\s]+)/g)].map(m=>m[1]));
 const codes=texts.flatMap(t=>[...t.matchAll(/Document Code:\s*([^\s]+)/g)].map(m=>m[1]));
 if(!ids.length||new Set(ids).size!==1||codes.length!==1||codes[0]!==ids[0])return manual('Document ID / Document Code missing or inconsistent.');
 const all=texts.join('\n');if(!/Document Information/i.test(all)||!/Signer(?:'|’)?s Details/i.test(all))return manual('Unknown signing-record layout.');
 const found=new Map<string,string>();const locations=new Set<number>();
 for(let index=0;index<texts.length;index++){
  const blocks=texts[index].split(/Signer Code:\s*/).slice(1);
  for(const block of blocks){
   const {code,type,at,conflict,signature}=signerFields(block);
   if(type==='Initial'&&!signature)continue;
   if(conflict)return manual('Conflicting fields within a signing record; inspect the original manually.');
   if(type!=='Signature'||!code)return manual('Unclear signer event or sign type.');
   if(!at||!/\d.*\d{1,2}:\d{2}/.test(at))return manual('Actual signing time not shown; manual inspection required.');
   if(found.has(code)&&found.get(code)!==at)return manual('Conflicting signing records for one party code.');
   found.set(code,at);locations.add(pages[index].page);
  }
 }
 // Retain ordinary views and initials as non-events. Only an exact duplicate
 // can safely be ignored when a signer-shaped Signature appears in history.
 for(const history of hiddenHistory)for(const block of history.split(/Signer Code:\s*/).slice(1)){
  const {code,at,conflict,signature}=signerFields(block);
  if(code&&signature&&(conflict||!at||found.get(code)!==at))
   return manual('Signing record boundary is unclear inside View History; inspect this file manually.');
 }
 return {status:'OBSERVED',count:found.size,pages:[...locations],reason:'Record count only; no name/identity match, signature authenticity or date verification.'};
}
