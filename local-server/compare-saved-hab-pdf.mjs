import { extractSavedDocument } from './saved-document-extraction.mjs';

const fields = ['effectiveDate', 'propertyInsuredSince', 'continuouslyInsuredSince', 'occupiedSince'];
const type = 'HAB_APPLICATION';
const envelope = (status, extra = {}) => ({
  ...extra, status, historical_provenance_verified: false,
  business_evidence_eligible: false, execution_authorized: false,
});

function observations(record, id) {
  if (record?.id !== id || !Array.isArray(record.parsedSources) ||
      !Array.isArray(record.logicalDocuments) || !Array.isArray(record.packagePages) ||
      !Number.isInteger(record.pageCount) || record.pageCount < 1 ||
      record.packagePages.length !== record.pageCount ||
      record.packagePages.some((page, i) => page.page !== i + 1 ||
        page.extractionStatus !== 'COMPLETE' ||
        (page.pageOcrStatus !== 'BLANK_PAGE' && page.extractionProvider !== 'embedded_pdf_text'))) return null;
  const sections = record.logicalDocuments.filter(s => s.documentType === type && s.presenceStatus === 'FOUND');
  const sources = record.parsedSources.filter(s => s.documentType === type);
  if (sections.length !== 1 || sources.length !== 1) return null;
  const [section] = sections, [source] = sources;
  if (section.physicalFileId !== id || source.documentId !== id || source.logicalDocumentId !== section.id ||
      !Number.isInteger(section.startPage) || !Number.isInteger(section.endPage) ||
      section.startPage < 1 || section.endPage < section.startPage || section.endPage > record.pageCount) return null;
  const output = new Map();
  for (const field of fields) {
    const evidence = source.fieldEvidence?.[field], value = source.data?.[field];
    if (source.corrections?.[field] || source.warnings?.some(w => w.field === field) ||
        evidence?.length !== 1 || typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) continue;
    const {page, provider} = evidence[0];
    if (provider !== 'embedded_pdf_text' || !Number.isInteger(page) ||
        page < section.startPage || page > section.endPage ||
        record.packagePages[page - 1].extractionProvider !== 'embedded_pdf_text') continue;
    output.set(field, {value, page});
  }
  return output;
}

// Internal, per document, and opt-in. No HTTP route, writes, or trust upgrade.
export async function compareSavedHabPdf(repo, caseId, documentId, limits) {
  try {
    const before = repo.getDocument(documentId);
    if (!before || before.case_id !== caseId) return envelope('UNVERIFIED', {reason: 'DOCUMENT_NOT_FOUND'});
    const historical = observations(JSON.parse(before.record_json), documentId);
    if (!historical?.size) return envelope('UNVERIFIED', {reason: 'NO_COMPARABLE_HISTORY'});
    const result = await extractSavedDocument(repo, caseId, documentId, limits);
    if (JSON.stringify(repo.getDocument(documentId)) !== JSON.stringify(before)) {
      return envelope('UNVERIFIED', {reason: 'DOCUMENT_CHANGED'});
    }
    const fresh = observations(result.analysis, documentId);
    if (!fresh?.size) return envelope('UNVERIFIED', {reason: 'NO_COMPARABLE_CURRENT_NATIVE_TEXT'});
    const checked_fields = [], differences = [], unchecked_fields = [];
    for (const field of fields) {
      const a = historical.get(field), b = fresh.get(field);
      if (!a || !b) { unchecked_fields.push(field); continue; }
      checked_fields.push(field);
      if (a.page !== b.page || a.value !== b.value) differences.push({
        field, previous_page: a.page, current_page: b.page,
        value_changed: a.value !== b.value, source_page_changed: a.page !== b.page,
      });
    }
    return envelope(differences.length ? 'REVIEW_DIFFERENCE'
      : checked_fields.length ? 'NO_DIFFERENCE_IN_CHECKED_FIELDS' : 'UNVERIFIED', {
      checked_fields, unchecked_fields, differences, stored_hash_status: result.upload_baseline_status,
    });
  } catch (error) {
    return envelope('UNVERIFIED', {reason: /^EXTRACTION_[A-Z_]+$/.test(error?.code ?? '') ? error.code : 'COMPARISON_UNAVAILABLE'});
  }
}
