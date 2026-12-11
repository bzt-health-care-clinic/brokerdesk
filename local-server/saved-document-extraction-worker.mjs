// Private Worker entry: launched only with captured bytes, never a caller path.
import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { createNodePdfAdapter } from './node-pdf-adapter.mjs';
import { localOcrHealth, requestLocalTesseract } from './local-tesseract.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
async function extract() {
  const {bytes,documentId,limits}=workerData;
  const adapter=await createNodePdfAdapter(limits);
  const {analyzePdfPackage}=await import('../lib/package-analysis.ts');
  const {sectionRevision}=await import('../lib/active-evidence.ts');
  const file=new File([bytes],'stored-document.pdf',{type:'application/pdf'});
  const inputHash=sha(bytes),health=await localOcrHealth();
  const analysis=await analyzePdfPackage({id:documentId,fileName:file.name,mimeType:file.type,
    size:bytes.length,documentType:'OTHER',state:'UPLOADED',
    classification:{documentType:'OTHER',confidence:0,reason:'Saved bytes not yet analyzed'}},
  file,adapter,{async extract(derivedPage){
    if(health.state!=='ONLINE')throw Object.assign(Error('Local OCR unavailable'),{code:'OCR_NOT_CONFIGURED'});
    // The adapter generated this image from the captured PDF, not a client upload.
    return requestLocalTesseract(derivedPage);
  }},{maxOcrBytes:8*1024*1024});
  const outputDigest=sha(JSON.stringify((analysis.parsedSources??[]).map(s=>({
    documentId:s.documentId,logicalDocumentId:s.logicalDocumentId,sourceRevision:s.sourceRevision,
    data:s.data,fieldEvidence:s.fieldEvidence,warnings:s.warnings,entities:s.entities,
  }))));
  const revision=sha(JSON.stringify({schema:1,documentId,inputHash,outputDigest,
    parserVersion:analysis.parserVersion,extractionVersion:analysis.extractionVersion}));
  const sources=(analysis.parsedSources??[]).map(source=>{
    const section=analysis.logicalDocuments.find(s=>s.id===source.logicalDocumentId);
    if(!section||section.physicalFileId!==documentId||source.documentId!==documentId||
       source.sourceRevision!==sectionRevision(section))throw Object.assign(Error('Invalid section'),{code:'EXTRACTION_SECTION_INVALID'});
    const fields=[source,...(source.entities??[])].flatMap(part=>Object.entries(part.fieldEvidence).map(([field,evidence])=>({
      field,entity_id:part===source?null:part.id,value:part.data[field],
      evidence:evidence.map(e=>({...e,location_status:Number.isInteger(e.page)&&e.page>=section.startPage&&
        e.page<=section.endPage&&analysis.packagePages.some(p=>p.page===e.page)?'LOCATED':'UNLOCATED'})),
    })));
    return {physical_document_id:documentId,logical_section_id:section.id,
      section_revision:sectionRevision(section),physical_start_page:section.startPage,physical_end_page:section.endPage,
      extraction_input_sha256:inputHash,extraction_revision:revision,generation_method:'NODE_SAVED_PDF_READ_ONLY',fields};
  });
  return {schema_version:1,processing_status:'SERVER_PROCESSED',business_evidence_eligible:false,
    execution_authorized:false,physical_document_id:documentId,extraction_input_sha256:inputHash,
    extraction_revision:revision,parsed_output_digest:outputDigest,
    parser_version:analysis.parserVersion,extraction_version:analysis.extractionVersion,
    ocr_health:health.state,sources,
    page_cache_hashes:analysis.packagePages.map(p=>({physical_page:p.page,page_cache_hash:p.sourceHash})),analysis};
}
if(parentPort){
  try{parentPort.postMessage({result:await extract()});}
  catch(error){
    const codes=new Set(['EXTRACTION_DEPENDENCY_UNAVAILABLE','EXTRACTION_PAGE_LIMIT','EXTRACTION_PDF_UNREADABLE',
      'EXTRACTION_INVALID_LIMITS','EXTRACTION_SECTION_INVALID']);
    parentPort.postMessage({error:codes.has(error?.code)?error.code:'EXTRACTION_PROCESSING_FAILED'});
  }finally{parentPort.close();}
}
