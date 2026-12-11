// Isolated feasibility prototype. Never imported by production code.
// SERVER_PROCESSED means execution in this Node test, not trusted business evidence.
import { openSync, closeSync, readFileSync, fstatSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { analyzePdfPackage } from '../../lib/package-analysis.ts';
import { sectionRevision } from '../../lib/active-evidence.ts';
import { localOcrHealth, requestLocalTesseract } from '../../local-server/local-tesseract.mjs';
import { nodePdfAdapter } from './p0-v1-pdf.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const observation = s => JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
const changed = () => Object.assign(Error('Saved input changed during the prototype operation'), {code:'INPUT_VERSION_CHANGED'});

export async function inspectSavedPdf(repo, caseId, documentId) {
  // No absolute path, parsed JSON, page cache, section definition or hash supplied
  // by a caller is an input. Only the repository's own locator is used.
  const saved = repo.documentPath(documentId);
  if (!saved || saved.row.case_id !== caseId) throw Object.assign(Error('Document not found in this Case'), {code:'DOCUMENT_NOT_FOUND'});
  const persisted = JSON.parse(saved.row.record_json);
  const descriptor = openSync(saved.path, 'r');
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile()) throw Error('Saved Document is not a regular file');
    const bytes = readFileSync(descriptor);
    if (observation(before) !== observation(fstatSync(descriptor))) throw changed();
    const inputHash = sha(bytes);
    const file = new File([bytes], 'stored-document.pdf', {type:'application/pdf'});
    const health = await localOcrHealth();
    const ocr = {async extract(derivedPage) {
      if (health.state !== 'ONLINE') throw Object.assign(Error('Local OCR unavailable'), {code:'OCR_NOT_CONFIGURED'});
      return requestLocalTesseract(derivedPage);
    }};
    // Start from an empty record: never spread persisted/client parsed state or
    // reuse its page cache, manual sections, field values or sourceHash.
    const analysis = await analyzePdfPackage({id:documentId, fileName:file.name,
      mimeType:file.type, size:bytes.length, documentType:'OTHER', state:'UPLOADED',
      classification:{documentType:'OTHER',confidence:0,reason:'Server prototype has not parsed these bytes'}},
    file, nodePdfAdapter, ocr, {maxOcrBytes:8*1024*1024});
    const after = repo.getDocument(documentId);
    if (!after || JSON.stringify(after) !== JSON.stringify(saved.row) ||
      observation(before) !== observation(fstatSync(descriptor)) ||
      observation(before) !== observation(statSync(saved.path))) throw changed();

    // Bind the stable ID to the actual output as well as bytes/parser versions;
    // the same PDF can produce different OCR output with another engine/model.
    // This digest is an identifier, NOT a signature or production credential.
    const outputDigest = sha(JSON.stringify((analysis.parsedSources ?? []).map(s => ({
      documentId:s.documentId, logicalDocumentId:s.logicalDocumentId, sourceRevision:s.sourceRevision,
      data:s.data, fieldEvidence:s.fieldEvidence, warnings:s.warnings, entities:s.entities,
    }))));
    const revision = sha(JSON.stringify({prototype_schema:1, documentId, inputHash, outputDigest,
      extractionVersion:analysis.extractionVersion, parserVersion:analysis.parserVersion}));
    const sources = (analysis.parsedSources ?? []).map(source => {
      const section = analysis.logicalDocuments.find(s => s.id === source.logicalDocumentId);
      if (!section || source.documentId !== documentId || section.physicalFileId !== documentId ||
        source.sourceRevision !== sectionRevision(section)) throw Error('Parser produced an inconsistent section binding');
      const parts = [source, ...(source.entities ?? [])];
      const fields = parts.flatMap(part => Object.entries(part.fieldEvidence).map(([field, evidence]) => ({
        field, entity_id:part === source ? null : part.id, value:part.data[field],
        evidence:evidence.map(e => ({...e, location_status:Number.isInteger(e.page) &&
          e.page >= section.startPage && e.page <= section.endPage && analysis.packagePages.some(p => p.page === e.page)
          ? 'LOCATED' : 'UNLOCATED'})),
      })));
      return {physical_document_id:documentId, logical_section_id:section.id,
        section_revision:sectionRevision(section), physical_start_page:section.startPage,
        physical_end_page:section.endPage, extraction_input_sha256:inputHash,
        extraction_revision:revision, generation_method:'NODE_PDFJS_PRODUCTION_PARSERS_TEST_ONLY', fields};
    });
    return {prototype_schema_version:1, processing_status:'SERVER_PROCESSED', test_only:true,
      execution_authorized:false, business_evidence_eligible:false,
      physical_document_id:documentId, captured_file_sha256:inputHash,
      persisted_upload_sha256:persisted.sourceHash ?? null,
      extraction_input_sha256:inputHash, extraction_revision:revision, parsed_output_digest:outputDigest,
      upload_baseline_status:!persisted.sourceHash ? 'MISSING' : persisted.sourceHash === inputHash ? 'MATCH' : 'MISMATCH',
      ocr_health:health.state,
      page_cache_hashes:analysis.packagePages.map(p => ({physical_page:p.page,page_cache_hash:p.sourceHash})),
      sources, analysis};
  } finally { closeSync(descriptor); }
}
