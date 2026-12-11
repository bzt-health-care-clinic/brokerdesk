"use client";

import { RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileSearch, RefreshCw, Upload, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { applyManualCorrection, BrowserFileStore, classifyDocument, ingestFiles, LocalTextProvider, reprocessDocument } from "@/lib/document-ingestion";
import { DocumentType, LogicalDocument, UploadedDocumentRecord } from "@/lib/extraction-types";
import { DocumentRepository } from "@/lib/local-repositories";
import { EmbeddedPdfTextProvider, OcrServerHealth, RoutingDocumentExtractor } from "@/lib/ocr-providers";
import { getCanonicalInstitution, InstitutionRole } from "@/lib/institution-directory";
import { DOCUMENT_UPLOAD_ACCEPT, openDocumentPicker } from "@/lib/file-picker";
import { suggestDocumentFilename } from "@/lib/document-filenames";
import { acceptedDroppedFiles } from "@/lib/document-drop";
import { analyzePdfPackage, getBrowserPdfAdapter, packageFailureRecord } from "@/lib/package-analysis";
import { updateLogicalSections, regroupSignedApplication } from "@/lib/local-reparse";
import { buildDocumentDiagnostics } from "@/lib/step5b05-diagnostics";
import { HttpLocalTesseractTransport, LocalTesseractProvider } from "@/lib/local-ocr-transport";
import { PAGE_OCR_LABELS, pageStatus } from "@/lib/pdf-page-ocr-status";


const LOCAL_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;

export const DOCUMENT_TYPES: DocumentType[] = ["AUTO_APPLICATION", "AUTO_QUOTE", "OWNERSHIP", "BILL_OF_SALE", "VEHICLE_PHOTO", "SAFETY_INSPECTION", "STUDENT_PROOF", "ANTI_THEFT_PROOF", "RETIREMENT_PROOF", "MVR", "DASH", "DRIVER_TRAINING_CERTIFICATE", "PAYMENT_AUTHORIZATION", "CANCELLATION_REQUEST", "WINTER_TIRE_PROOF", "PRIOR_AUTO_POLICY", "LEASE_DOCUMENT", "FINANCE_DOCUMENT", "OPCF_FORM", "POLICY_CHANGE", "PORTAL_SCREENSHOT", "HAB_APPLICATION", "HAB_QUOTE", "PRIOR_PROPERTY_POLICY", "MORTGAGE_DOCUMENT", "CTSAC_MEMBERSHIP_APPLICATION", "DIPLOMA", "DEGREE_CERTIFICATE", "VOID_CHEQUE", "OTHER"];
const DOCUMENT_LABELS: Partial<Record<DocumentType, string>> = { AUTO_APPLICATION: "Signed Application", AUTO_QUOTE: "Auto Quote", BILL_OF_SALE: "Bill of Sale", VEHICLE_PHOTO: "Vehicle Photo", SAFETY_INSPECTION: "Vehicle Safety Inspection", STUDENT_PROOF: "Student Discount Evidence", ANTI_THEFT_PROOF: "Anti-theft Installation / Activation Evidence", RETIREMENT_PROOF: "Retirement Discount Evidence", DASH: "DASH / AutoPlus", DRIVER_TRAINING_CERTIFICATE: "Graduation Certificate", PAYMENT_AUTHORIZATION: "Payment Authorization", CANCELLATION_REQUEST: "Cancellation Request", LEASE_DOCUMENT: "Lease Agreement", OPCF_FORM: "OPCF / Endorsement Form", POLICY_CHANGE: "Policy Change Document" };
const label = (value: string) => DOCUMENT_LABELS[value as DocumentType] ?? value.replaceAll("_", " ").replace(/\b\w/g, (character) => character.toUpperCase());
function recordText(record: UploadedDocumentRecord) { return record.raw?.normalizedText ?? record.raw?.rawText ?? record.raw?.text ?? record.packagePages?.map((page) => page.text ?? "").filter(Boolean).join("\n\n") ?? ""; }

function canonicalFor(record: UploadedDocumentRecord) {
  const data = record.parsed?.data ?? {};
  const choices: { role: InstitutionRole; name: unknown }[] = [
    { role: "lessor", name: data.lessor }, { role: "lienholder", name: data.lienholder }, { role: "mortgagee", name: data.mortgagee },
  ];
  for (const choice of choices) if (typeof choice.name === "string") {
    const match = getCanonicalInstitution(choice.role, choice.name);
    if (match) return { role: choice.role, ...match };
  }
  return null;
}

export function IngestionPanel({ caseId, insuredName, records, repository, onChange, onAudit, inputRef, subjects = [] }: { subjects?: { id: string; type: string; label: string }[]; caseId: string; insuredName?: string; records: UploadedDocumentRecord[]; repository: DocumentRepository; onChange: (records: UploadedDocumentRecord[]) => void; onAudit?: (action: string, documentId?: string) => void; inputRef?: RefObject<HTMLInputElement | null> }) {
  const store = useMemo(() => new BrowserFileStore(), []);
  // The server selects the configured local provider.
  const localTransport=useMemo(()=>new HttpLocalTesseractTransport(),[]);
  const extractor=useMemo(()=>new RoutingDocumentExtractor([
    new LocalTextProvider(store),new EmbeddedPdfTextProvider(store),
    new LocalTesseractProvider(store,localTransport)
  ]),[store,localTransport]);
  const internalInputRef = useRef<HTMLInputElement>(null);
  const pickerRef = inputRef ?? internalInputRef;
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const [ocrHealth, setOcrHealth] = useState<OcrServerHealth>({ state: "NOT_CONFIGURED" });
  const [ocrProcessingId, setOcrProcessingId] = useState<string | null>(null);
  const [readIssues, setReadIssues] = useState<Record<string,string>>({});
  const [autoOcr, setAutoOcr] = useState(true);
  const scope = useMemo(() => Symbol(caseId), [caseId]);
  const latest = useRef<{scope: symbol; records: UploadedDocumentRecord[]; onChange: typeof onChange} | null>(null);
  useLayoutEffect(() => {
    latest.current = {scope,records,onChange};
    return () => { latest.current = null; };
  }, [scope,records,onChange]);
  const isCurrent = () => latest.current?.scope === scope;
  const showError = (message: string) => { if (isCurrent()) window.alert(message); };
  function publish(change: (current: UploadedDocumentRecord[]) => UploadedDocumentRecord[]) {
    const active = latest.current;
    if (active?.scope !== scope) return;
    active.records = change(active.records);
    active.onChange(active.records);
  }
  function publishRecord(record: UploadedDocumentRecord, replacedId = record.id) {
    publish(current => current.map(item => item.id === replacedId ? record : item));
  }

  useEffect(() => { const timer = window.setTimeout(() => { void localTransport.health().then(setOcrHealth).catch(() => setOcrHealth({ state: "OFFLINE" })); }, 250); return () => window.clearTimeout(timer); }, [localTransport]);
  useEffect(() => { setAutoOcr(window.localStorage.getItem("brokerdesk.autoOcrOnUpload") !== "false"); }, []);
  useEffect(() => {
    const preventFileNavigation = (event: DragEvent) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); };
    document.addEventListener("dragover", preventFileNavigation);
    document.addEventListener("drop", preventFileNavigation);
    return () => { document.removeEventListener("dragover", preventFileNavigation); document.removeEventListener("drop", preventFileNavigation); };
  }, []);

  async function persistPackageFailure(record: UploadedDocumentRecord, error: unknown) {
    try { publishRecord(await repository.update(packageFailureRecord(record, error))); }
    catch { showError("The file could not be saved as needing review. Reopen the case to check its saved state."); }
  }

  async function importFiles(files: FileList | File[] | null, replacedId?: string) {
    if (!isCurrent() || busy || ocrProcessingId || !files || files.length === 0) return;
    const sourceFiles = Array.from(files);
    const oversized = sourceFiles.filter((file) => file.size > LOCAL_UPLOAD_LIMIT_BYTES);
    if (oversized.length) { window.alert(`${oversized.map((file) => file.name).join(", ")} exceeds the 50 MB local upload limit. Split or compress the file, then try again.`); return; }
    setBusy(true);
    let currentHealth = ocrHealth;
    try {
      if (autoOcr) { try { currentHealth = await localTransport.health(); } catch { currentHealth = { state: "OFFLINE" }; } if (isCurrent()) setOcrHealth(currentHealth); }
      // Local OCR is used only for unreadable pages; no cloud fallback.
      const added: UploadedDocumentRecord[] = [];
      for (const file of sourceFiles) {
        if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) { const id = crypto.randomUUID(); store.register(id, file); const classification = classifyDocument(file.name, file.type); added.push({ id, fileName: file.name, mimeType: file.type || "application/pdf", size: file.size, documentType: classification.documentType, classification, state: "UPLOADED", logicalDocuments: [], packageProgress: { status: "NOT_STARTED", processed: 0, total: 0, embedded: 0, ocr: 0, failed: 0, updatedAt: new Date().toISOString() } }); }
        else { const [record] = await ingestFiles([file], store, extractor); added.push(record); }
      }
      const results = await Promise.allSettled(added.map((record, index) => replacedId
        ? repository.replace(replacedId, sourceFiles[index], record)
        : repository.upload(caseId, sourceFiles[index], record)));
      const savedEntries = results.flatMap((result, index) => result.status === "fulfilled" ? [{ record: result.value, file: sourceFiles[index] }] : []);
      const failedUploads = results.flatMap((result, index) => result.status === "rejected" ? [sourceFiles[index].name] : []);
      if (failedUploads.length) showError(replacedId ? "Could not replace the attachment. Reopen the case to check its saved state."
        : `Could not save: ${failedUploads.join(", ")}. Other files in this batch were kept.`);
      if (replacedId && savedEntries[0]) publishRecord(savedEntries[0].record, replacedId);
      else if (savedEntries.length) publish(current => [...current, ...savedEntries.filter(entry => !current.some(item => item.id === entry.record.id)).map(entry => entry.record)]);
      for (const entry of savedEntries) if (entry.record.mimeType === "application/pdf" || /\.pdf$/i.test(entry.record.fileName)) {
        let persisted = entry.record;
        try {
          const pdfAdapter = await getBrowserPdfAdapter();
          await analyzePdfPackage(entry.record, entry.file, pdfAdapter, { extract: async (page) => {
            if (!autoOcr || currentHealth.state !== "ONLINE") throw Object.assign(new Error("Local OCR is not configured or offline."), {code:"OCR_NOT_CONFIGURED"});
            return localTransport.extract(page);
          } }, { maxOcrBytes: currentHealth.maxFileBytes ?? 1024 * 1024,
            concurrency: Number(window.localStorage.getItem("brokerdesk.packageOcrConcurrency") || 1),
            onProgress: async (progress) => { persisted = await repository.update(progress); publishRecord(persisted); } });
        } catch (error) { await persistPackageFailure(persisted, error); }
      }
    } finally {
      // No external OCR provider is enabled.
      setBusy(false);
      if (isCurrent() && pickerRef.current) pickerRef.current.value = "";
    }
  }
  function upload(files: FileList | File[] | null) { return importFiles(files); }

  async function regroupApplication(record: UploadedDocumentRecord) {
    if(!window.confirm("Regroup this signed application into one physical section? Old signed/name confirmations will need to be repeated. Confirm only after reviewing source pages."))return;
    try{
      const updated=await regroupSignedApplication(record);
      const saved=await repository.update(updated);
      publishRecord(saved);
      onAudit?.("SIGNED_APPLICATION_REGROUP",record.id);
      showError("Application regrouped. Reconfirm names and signatures against the full original source before submitting.");
    }catch(error){showError(error instanceof Error?error.message:"Cannot regroup this source safely.");}
  }
  async function reread(record: UploadedDocumentRecord) {
    if (busy || ocrProcessingId || !record.sourceHash || record.staleExtraction) return;
    const key=JSON.stringify([caseId,record.id]);
    const issue=(message:string)=>setReadIssues(current=>({...current,[key]:message}));
    issue("");
    if (Object.keys(record.parsed?.corrections ?? {}).length ||
        record.parsedSources?.some(source => Object.keys(source.corrections ?? {}).length)) {
      issue("Manual corrections were kept. Open the original to review them."); return;
    }
    setOcrProcessingId(record.id);
    try {
      const file = await repository.fetchFile(record);
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
      if (hash !== record.sourceHash) { issue("The saved original has changed. Use Replace to supply the original."); return; }
      store.register(record.id,file);
      const health = await localTransport.health().catch((): OcrServerHealth => ({state:"OFFLINE"}));
      setOcrHealth(health);
      const updated = record.mimeType === "application/pdf" || /\.pdf$/i.test(record.fileName)
        ? await analyzePdfPackage(record,file,await getBrowserPdfAdapter(),{extract:async page=>{
            if(health.state!=="ONLINE")throw Object.assign(new Error("Local scan reading is unavailable."),{code:"OCR_NOT_CONFIGURED"});
            return localTransport.extract(page);
          }},{maxOcrBytes:health.maxFileBytes??1024*1024,force:true})
        : await reprocessDocument(record,extractor,true);
      if ((updated.state === "FAILED" || updated.packageProgress?.status === "PARTIAL") && record.state === "PARSED") {
        issue("Some content could not be read. Previous results were kept for review."); return;
      }
      if (!isCurrent() || JSON.stringify(latest.current?.records.find(item=>item.id===record.id)) !== JSON.stringify(record)) return;
      const saved = await repository.update(updated);
      publishRecord(saved);
    } catch(error) {
      issue("Could not read the saved original. Previous results were kept for review.");
    } finally { setOcrProcessingId(null); }
  }

  async function reviewSuggestion(record: UploadedDocumentRecord, id: string, status: "ACCEPTED" | "IGNORED") { const changed = { ...record, suggestedSections: record.suggestedSections?.map((item) => item.id === id ? { ...item, suggestionStatus: status } : item) }; const updated = await updateLogicalSections({ ...record, suggestedSections: changed.suggestedSections }, [...(record.logicalDocuments ?? []).filter(s => s.classificationSource === "MANUAL"), ...(changed.suggestedSections ?? []).filter(s => s.suggestionStatus === "ACCEPTED")]); const persisted = await repository.update(updated); publishRecord(persisted); }
  async function acceptAllSuggestions(record: UploadedDocumentRecord) { const changed = { ...record, suggestedSections: record.suggestedSections?.map((item) => ({ ...item, suggestionStatus: "ACCEPTED" as const })) }; const updated = await updateLogicalSections({ ...record, suggestedSections: changed.suggestedSections }, [...(record.logicalDocuments ?? []).filter(s => s.classificationSource === "MANUAL"), ...(changed.suggestedSections ?? []).filter(s => s.suggestionStatus === "ACCEPTED")]); const persisted = await repository.update(updated); publishRecord(persisted); }
  async function editSuggestion(record: UploadedDocumentRecord, section: NonNullable<UploadedDocumentRecord["suggestedSections"]>[number]) { const type = window.prompt(`Document type:\n${DOCUMENT_TYPES.join(", ")}`, section.documentType) as DocumentType | null; if (!type || !DOCUMENT_TYPES.includes(type)) return; const startPage = Number(window.prompt("Start page:", String(section.startPage ?? 1))); const endPage = Number(window.prompt("End page:", String(section.endPage ?? startPage))); if (!Number.isInteger(startPage) || !Number.isInteger(endPage) || startPage < 1 || endPage < startPage) return; const stamp = new Date().toISOString(); const manual = { ...section, id: crypto.randomUUID(), documentType: type, title: label(type), startPage, endPage, classificationSource: "MANUAL" as const, classificationConfidence: 1, createdAt: stamp, updatedAt: stamp }; const changed = { ...record, logicalDocuments: [...(record.logicalDocuments ?? []).filter((item) => item.id !== section.id), manual], suggestedSections: record.suggestedSections?.map((item) => item.id === section.id ? { ...item, suggestionStatus: "IGNORED" as const } : item) }; const updated = await updateLogicalSections({ ...record, suggestedSections: changed.suggestedSections }, changed.logicalDocuments); const persisted = await repository.update(updated); publishRecord(persisted); }

  async function correctExtraction(record: UploadedDocumentRecord) {
    const fields = Object.keys(record.parsed?.data ?? {});
    if (!fields.length) return;
    const field = window.prompt(`Field to correct:\n${fields.join(", ")}`, fields[0]);
    if (!field || !fields.includes(field)) return;
    const value = window.prompt("Correct value:", String(record.parsed?.data[field] ?? ""));
    if (value === null) return;
    const corrected = applyManualCorrection(record, field, value);
    setBusy(true);
    try {
      const saved = await repository.update(corrected);
      publishRecord(saved);
      onAudit?.("OCR_CORRECTION", record.id);
    } catch { showError("Could not save the correction. The previous value was kept."); }
    finally { setBusy(false); }
  }

  async function reclassify(record: UploadedDocumentRecord, documentType: DocumentType) {
    const stamp = new Date().toISOString();
    const logicalDocuments = record.logicalDocuments?.length ? record.logicalDocuments.map((item, index) => index === 0 ? { ...item, documentType, title: label(documentType), presenceStatus: "FOUND" as const, classificationSource: "MANUAL" as const, classificationConfidence: 1, validationStatus: "NOT_EVALUATED" as const, updatedAt: stamp } : item) : [{ id: crypto.randomUUID(), physicalFileId: record.id, documentType, title: label(documentType), startPage: 1, endPage: record.pageCount, presenceStatus: "FOUND" as const, parseStatus: "NOT_EVALUATED" as const, validationStatus: "NOT_EVALUATED" as const, classificationSource: "MANUAL" as const, classificationConfidence: 1, createdAt: stamp, updatedAt: stamp }];
    const changed = { ...record, documentType, logicalDocuments, classification: { documentType, confidence: 1, reason: "Manually classified by broker." }, state: "CLASSIFIED" as const };
    const updated = await repository.update({ ...await updateLogicalSections(record, logicalDocuments), documentType, classification: changed.classification });
    publishRecord(updated);
  }

  function chooseSubject(type?: string, previousId?: string) {
    const candidates = subjects.filter(s => s.type === type);
    if (!candidates.length) return undefined;
    const previous = candidates.findIndex(s => s.id === previousId);
    const answer = window.prompt(`Associate section with a specific ${type?.toLowerCase()} (blank = unassigned):\n${candidates.map((s, i) => `${i + 1}. ${s.label}`).join("\n")}`, previous < 0 ? "" : String(previous + 1));
    if (answer === null) return previousId;
    return candidates[Number(answer) - 1]?.id;
  }
  async function saveSections(record: UploadedDocumentRecord, logicalDocuments: LogicalDocument[]) { const updated = await repository.update(await updateLogicalSections(record, logicalDocuments)); publishRecord(updated); }
  async function addSection(record: UploadedDocumentRecord) {
    const type = window.prompt(`Document type:\n${DOCUMENT_TYPES.join(", ")}`, "AUTO_APPLICATION") as DocumentType | null; if (!type || !DOCUMENT_TYPES.includes(type)) return;
    const startPage = Number(window.prompt("Start page:", "1")); const endPage = Number(window.prompt("End page:", String(startPage))); if (!Number.isInteger(startPage) || !Number.isInteger(endPage) || startPage < 1 || endPage < startPage) return;
    const subjectName = window.prompt("Driver or vehicle name (optional):", "") || undefined; const subjectType = subjectName ? (window.prompt("Subject type (DRIVER or VEHICLE):", ["MVR", "DASH", "DRIVER_TRAINING_CERTIFICATE"].includes(type) ? "DRIVER" : "VEHICLE") || undefined) : undefined; const documentSubtype = type === "VEHICLE_PHOTO" ? (window.prompt("Photo view (FRONT, REAR, LEFT, RIGHT, VIN, DAMAGE or OTHER):", "FRONT") || undefined) : undefined; const stamp = new Date().toISOString();
    const subjectId = chooseSubject(subjectType);
    await saveSections(record, [...(record.logicalDocuments ?? []), { id: crypto.randomUUID(), physicalFileId: record.id, documentType: type, title: label(type), startPage, endPage, subjectName, subjectType, subjectId, documentSubtype, presenceStatus: "FOUND", parseStatus: "NOT_EVALUATED", validationStatus: "NOT_EVALUATED", classificationSource: "MANUAL", classificationConfidence: 1, createdAt: stamp, updatedAt: stamp }]);
  }
  async function editSection(record: UploadedDocumentRecord, section: LogicalDocument) {
    const type = window.prompt(`Document type:\n${DOCUMENT_TYPES.join(", ")}`, section.documentType) as DocumentType | null; if (!type || !DOCUMENT_TYPES.includes(type)) return;
    const startPage = Number(window.prompt("Start page:", String(section.startPage ?? 1))); const endPage = Number(window.prompt("End page:", String(section.endPage ?? startPage))); if (!Number.isInteger(startPage) || !Number.isInteger(endPage) || startPage < 1 || endPage < startPage) return;
    const subjectName = window.prompt("Driver or vehicle name (optional):", section.subjectName ?? "") || undefined; const subjectType = subjectName ? (window.prompt("Subject type (DRIVER or VEHICLE):", section.subjectType ?? (["MVR", "DASH", "DRIVER_TRAINING_CERTIFICATE"].includes(type) ? "DRIVER" : "VEHICLE")) || undefined) : undefined; const documentSubtype = type === "VEHICLE_PHOTO" ? (window.prompt("Photo view (FRONT, REAR, LEFT, RIGHT, VIN, DAMAGE or OTHER):", section.documentSubtype ?? "FRONT") || undefined) : undefined;
    const subjectId = chooseSubject(subjectType, section.subjectId);
    await saveSections(record, (record.logicalDocuments ?? []).map((item) => item.id === section.id ? { ...item, documentType: type, title: label(type), startPage, endPage, subjectName, subjectType, subjectId, documentSubtype, presenceStatus: "FOUND", classificationSource: "MANUAL", validationStatus: "NOT_EVALUATED", updatedAt: new Date().toISOString() } : item));
  }
  async function renameSaved(record: UploadedDocumentRecord) {
    const suggestion = suggestDocumentFilename(record, insuredName); if (!suggestion) return;
    const filename = window.prompt(`Current filename:\n${record.currentFileName ?? record.fileName}\n\nSuggested filename:\n${suggestion}\n\nEdit the suggestion if needed, choose OK to apply, or Cancel to keep the original.`, suggestion);
    if (!filename?.trim()) return; const updated = await repository.rename(record.id, filename.trim()); publishRecord(updated);
  }

  async function deleteSaved(record: UploadedDocumentRecord) {
    if (!window.confirm(`Delete ${record.fileName}?\n\nThis permanently removes the local file, extracted source data, and related evidence. This action cannot be undone.`)) return;
    await repository.delete(record.id);
    publish(current => current.filter(item => item.id !== record.id));
  }

  async function replaceSaved(record: UploadedDocumentRecord) {
    const picker = document.createElement("input"); picker.type = "file"; picker.accept = ".pdf,image/*,.txt,.json,.csv,.xml";
    picker.onchange = () => { const file = picker.files?.[0]; if (file) void importFiles([file], record.id); };
    picker.click();
  }

  return <div className="ingestion-block">
    <details className="document-reading-settings"><summary>Reading settings</summary>
      <div className={`ocr-health state-${ocrHealth.state.toLowerCase()}`} role="status" aria-live="polite"><span className="ocr-health-dot" /><div><strong>{ocrHealth.provider === "rapidocr_onnx" ? "Local RapidOCR (ONNX)" : ocrHealth.provider === "local_tesseract" ? "Local Tesseract OCR" : "Local OCR"} · {label(ocrHealth.state)}</strong><small>{ocrHealth.state === "ONLINE" ? "Local CPU · scanned pages only · no cloud upload" : ocrHealth.state === "NOT_CONFIGURED" ? "Configure an approved local OCR provider" : "Manual review remains available"}</small></div><label className="auto-ocr-toggle"><input type="checkbox" checked={autoOcr} onChange={(event) => { setAutoOcr(event.target.checked); window.localStorage.setItem("brokerdesk.autoOcrOnUpload", String(event.target.checked)); }} /> Auto OCR on upload</label><Button variant="outline" size="sm" type="button" onClick={() => void localTransport.health().then(setOcrHealth).catch(() => setOcrHealth({ state: "OFFLINE" }))}>Check</Button></div>
    </details>
    <input ref={pickerRef} className="sr-only" type="file" multiple accept={DOCUMENT_UPLOAD_ACCEPT} onChange={(event) => upload(event.target.files)} />
    <div className={`upload-zone active-upload${dragOver ? " is-drag-over" : ""}`} onClick={() => !busy && openDocumentPicker(pickerRef.current)} role="button" tabIndex={busy ? -1 : 0} aria-busy={busy} aria-disabled={busy} onKeyDown={(event) => { if (!busy && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); openDocumentPicker(pickerRef.current); } }} onDragEnter={(event) => { event.preventDefault(); event.stopPropagation(); dragDepth.current += 1; setDragOver(true); }} onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"; }} onDragLeave={(event) => { event.preventDefault(); event.stopPropagation(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragOver(false); }} onDrop={(event) => { event.preventDefault(); event.stopPropagation(); dragDepth.current = 0; setDragOver(false); if (!busy) void upload(acceptedDroppedFiles(event.dataTransfer.files)); }}>
      <Upload /><strong>{busy ? "Processing files…" : "Drop or choose files"}</strong><span>PDF, image, text · batch upload · 50 MB maximum per file</span><span className="upload-cta" aria-hidden="true">Choose files</span>
    </div>
    {records.length > 0 && <div className="ingestion-list">{records.map((record) => {
      const canonical = canonicalFor(record);
      const needsOriginal=!record.sourceHash||record.staleExtraction||Boolean(record.currentSourceHash&&record.currentSourceHash!==record.sourceHash);
      const readIssue=readIssues[JSON.stringify([caseId,record.id])];
      const shownState=readIssue||needsOriginal?"NEEDS_REVIEW":record.state;
      return <article className="ingestion-record" key={record.id}>
        <div className="record-top"><FileSearch /><div><strong>{record.currentFileName ?? record.fileName}</strong><span>{record.originalFileName && record.currentFileName && record.originalFileName !== record.currentFileName ? `Original: ${record.originalFileName} · ` : ""}{shownState.replaceAll("_", " ")} · {Math.round(record.classification.confidence * 100)}% classification</span></div><span className={`record-state state-${shownState.toLowerCase()}`}>{shownState === "PARSED" ? "Parsed" : shownState === "FAILED" ? "Failed" : "Review"}</span></div>
        <p className="classification-reason">{record.classification.reason}</p>
        <p className="extraction-summary" role="status">{ocrProcessingId===record.id?"Reading the saved original...":readIssue?`Needs review. ${readIssue}`:needsOriginal?"Replace with the original to check this file.":record.state==="PARSED"?"File read. Review any outstanding case checks.":"Needs review."}</p>
        {record.packageProgress && record.packageProgress.status !== "NOT_STARTED" && <div className="package-progress" role="status" aria-live="polite"><strong>Package analysis: {record.packageProgress.processed}/{record.packageProgress.total} pages</strong><span>Embedded text: {record.packageProgress.embedded} · OCR: {record.packageProgress.ocr} · Failed: {record.packageProgress.failed} · {label(record.packageProgress.status)}</span><progress aria-label={`Package analysis ${record.packageProgress.processed} of ${record.packageProgress.total} pages`} max={Math.max(1, record.packageProgress.total)} value={record.packageProgress.processed} /></div>}
        {record.packagePages?.length ? <details className="page-extraction-details">
          <summary>Page status / retry details</summary>
          <div>{record.packagePages.map(page=><div key={page.page}>
            <strong>Page {page.page}: {PAGE_OCR_LABELS[pageStatus(page)]}</strong>
            {page.extractionStatus==="FAILED"&&page.error?<small> — {page.error}</small>:null}
          </div>)}</div>
        </details>:null}
        <div className="document-meta"><span>{Math.max(1, Math.round(record.size / 1024))} KB</span><span>{record.state.replaceAll("_", " ")}</span><span>{record.validation?.validationStatus?.replaceAll("_", " ") ?? "Not evaluated"}</span></div>
        <div className="record-actions">
          <Button type="button" variant="outline" size="sm" onClick={() => window.open(repository.openUrl(record.id), "_blank", "noopener,noreferrer")}>Open</Button>
          <Button type="button" variant="outline" size="sm" disabled={busy||Boolean(ocrProcessingId)||needsOriginal} onClick={() => void reread(record)}><RefreshCw />Re-read file</Button>
          <Button type="button" variant="outline" size="sm" disabled={busy||Boolean(ocrProcessingId)} onClick={() => replaceSaved(record)}>Replace</Button>
          <details><summary>More</summary><div className="record-actions">
            <Select disabled={busy||Boolean(ocrProcessingId)} value={record.documentType} onValueChange={(value) => reclassify(record,value as DocumentType)}><SelectTrigger size="sm" aria-label={`Classify ${record.fileName}`}><SelectValue /></SelectTrigger><SelectContent>{DOCUMENT_TYPES.map(type=><SelectItem value={type} key={type}>{label(type)}</SelectItem>)}</SelectContent></Select>
            {suggestDocumentFilename(record,insuredName)&&<Button variant="outline" size="sm" disabled={busy||Boolean(ocrProcessingId)} onClick={()=>renameSaved(record)}>Rename</Button>}
            {record.parsed&&<Button variant="outline" size="sm" disabled={busy||Boolean(ocrProcessingId)} onClick={()=>correctExtraction(record)}>Correct</Button>}
            <Button variant="outline" size="sm" disabled={busy||Boolean(ocrProcessingId)} className="delete-document" onClick={()=>deleteSaved(record)}>Delete</Button>
          </div></details>
        </div>
        {(record.mimeType === "application/pdf" || record.logicalDocuments?.length) && <details className="section-manager"><summary>Manage sections</summary>
        {(record.logicalDocuments??[]).filter(s=>["AUTO_APPLICATION","HAB_APPLICATION"].includes(s.documentType)).length>1&&
          <Button variant="outline" size="sm" onClick={()=>void regroupApplication(record)}>
            Regroup Signed Application
          </Button>}
        <Button variant="outline" size="sm" onClick={() => addSection(record)}>Add section</Button><div>{(record.logicalDocuments ?? []).map((section) => <article key={section.id}><div><strong>{label(section.documentType)}{section.subjectName ? ` — ${section.subjectName}` : ""}{section.documentSubtype ? ` — ${label(section.documentSubtype)}` : ""}</strong><span>{section.startPage === section.endPage ? `Page ${section.startPage ?? "—"}` : `Pages ${section.startPage ?? "—"}–${section.endPage ?? "—"}`} · Found · {label(section.validationStatus)}</span></div><Button variant="outline" size="sm" onClick={() => editSection(record, section)}>Edit</Button><Button variant="outline" size="sm" onClick={() => saveSections(record, (record.logicalDocuments ?? []).filter((item) => item.id !== section.id))}>Delete section</Button></article>)}</div></details>}
        {record.suggestedSections?.some((item) => item.suggestionStatus === "PENDING") && <details className="section-manager suggested-sections" open><summary>Suggested sections</summary><Button variant="outline" size="sm" onClick={() => void acceptAllSuggestions(record).catch((error) => persistPackageFailure(record, error))}>Accept all</Button><div>{record.suggestedSections.filter((item) => item.suggestionStatus === "PENDING").map((section) => <article key={section.id}><div><strong>{label(section.documentType)}</strong><span>{section.startPage === section.endPage ? `Page ${section.startPage}` : `Pages ${section.startPage}–${section.endPage}`} · {Math.round((section.classificationConfidence ?? 0) * 100)}% confidence</span><span>{section.evidenceSignals.join(" · ")}</span></div><Button variant="outline" size="sm" onClick={() => void reviewSuggestion(record, section.id, "ACCEPTED").catch((error) => persistPackageFailure(record, error))}>Accept</Button><Button variant="outline" size="sm" onClick={() => void editSuggestion(record, section).catch((error) => persistPackageFailure(record, error))}>Edit</Button><Button variant="outline" size="sm" onClick={() => void reviewSuggestion(record, section.id, "IGNORED").catch((error) => persistPackageFailure(record, error))}>Ignore</Button></article>)}</div></details>}
        {Boolean(record.raw?.metadata?.provider) && <p className="classification-reason">Provider: {label(String(record.raw?.metadata?.provider))}</p>}
        {(record.raw || record.packagePages?.length) && <details className="ocr-text-view"><summary>View OCR Text</summary><p>Normalized OCR text · read-only</p><pre>{recordText(record) || "No OCR text was returned."}</pre></details>}
        {/* STEP5B05_DIAGNOSTICS */}{(record.raw || record.packagePages?.length || record.parsedSources?.length) && <details className="ocr-diagnostics"><summary>PDF / OCR diagnostics</summary><pre>{JSON.stringify(buildDocumentDiagnostics(record), null, 2)}</pre></details>}
        {record.raw?.metadata?.reviewReason === "OCR SERVER OFFLINE" && <p className="record-error"><XCircle /> Some content could not be read. Review the original or use Re-read file.</p>}
        {record.error && <p className="record-error"><XCircle /> {record.error}</p>}
        {record.parsed?.warnings.map((warning, index) => <p className="record-warning" key={`${warning.code}-${index}`}>{warning.code === "EXTRACTION_PROVIDER_REQUIRED" ? (ocrHealth.state === "ONLINE" ? "Image/scanned PDF — run OCR or enter manually." : "OCR provider not configured — manual entry available.") : warning.message}</p>)}
        {canonical && <div className="canonical-match"><span>{label(canonical.role)} directory match</span><strong>{canonical.name}</strong><p>{canonical.address}</p></div>}
        {record.parsed && Object.keys(record.parsed.data).length > 0 && <details><summary>Parsed source object</summary><pre>{JSON.stringify({ data: record.parsed.data, corrections: record.parsed.corrections }, null, 2)}</pre></details>}
      </article>;
    })}</div>}
  </div>;
}
