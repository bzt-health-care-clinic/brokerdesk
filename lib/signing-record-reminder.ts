import type {UploadedDocumentRecord} from './extraction-types';
/** Advisory counts from current cached embedded saved-PDF pages only. Never an attestation/date parser. */
export function signingRecordReminder(record:UploadedDocumentRecord):{status:'OBSERVED'|'MANUAL';count?:number;pages:number[];reason:string}{
 const manual=(reason:string)=>({status:'MANUAL' as const,pages:[],reason});
 if(!record.sourceHash||record.currentSourceHash!==record.sourceHash||record.staleExtraction)return manual('Current saved source is unavailable or changed.');
 const pages=record.packagePages??[];
 if(!pages.length||pages.some(p=>p.extractionProvider!=='embedded_pdf_text'||p.extractionStatus!=='COMPLETE'))return manual('Scanned, incomplete or unreadable file: inspect the original manually.');
 const texts=pages.map(p=>(p.text??'').replace(/View History[\s\S]*?(?=Signer Information|$)/gi,''));
 const ids=texts.flatMap(t=>[...t.matchAll(/Document ID:\s*([^\s]+)/g)].map(m=>m[1]));
 const codes=texts.flatMap(t=>[...t.matchAll(/Document Code:\s*([^\s]+)/g)].map(m=>m[1]));
 if(!ids.length||new Set(ids).size!==1||codes.length!==1||codes[0]!==ids[0])return manual('Document ID / Document Code missing or inconsistent.');
 const all=texts.join('\n');if(!/Document Information/i.test(all)||!/Signer(?:'|’)?s Details/i.test(all))return manual('Unknown signing-record layout.');
 const found=new Map<string,string>();const locations=new Set<number>();
 for(let index=0;index<texts.length;index++){
  const blocks=texts[index].split(/Signer Code:\s*/).slice(1);
  for(const block of blocks){const code=block.match(/^(\S+)(?=\s+Signer Name:)/)?.[1];const type=block.match(/Sign Type:\s*([^\n]*?)(?:Text Signature|$)/im)?.[1]?.trim();
   if(type==='Initial')continue;
   if(type!=='Signature'||!code)return manual('Unclear signer event or sign type.');
   const at=block.match(/Signed At:\s*([^\n]*?)(?:Sign Expired:|$)/im)?.[1]?.trim();
   if(!at||!/\d.*\d{1,2}:\d{2}/.test(at))return manual('Actual signing time not shown; manual inspection required.');
   if(found.has(code)&&found.get(code)!==at)return manual('Conflicting signing records for one party code.');
   found.set(code,at);locations.add(pages[index].page);
  }
 }
 return {status:'OBSERVED',count:found.size,pages:[...locations],reason:'Record count only; no name/identity match, signature authenticity or date verification.'};
}
