// Adapter/transport doubles only. No Python, ONNX or real OCR engine is executed here.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { requestRapidOcr, rapidOcrHealth, rapidOcrPage } from "../local-server/local-rapidocr.mjs";
import { selectedLocalOcrHealth, requestSelectedLocalOcr } from "../local-server/local-ocr.mjs";
import { HttpLocalTesseractTransport, LocalTesseractProvider } from "../lib/local-ocr-transport.ts";
import { BrowserFileStore } from "../lib/document-ingestion.ts";
import { analyzePdfPackage } from "../lib/package-analysis.ts";
import { inboxRecoveryFixture } from "./helpers/inbox-recovery.mjs";
import { openDatabase } from "../local-server/database.mjs";
import { LocalRepositories } from "../local-server/repositories.mjs";
import { makePdf } from "./helpers/p0-v1-pdf.mjs";
import { createBlankAutoCase } from "../lib/case-factories.ts";
import { reconcileDocumentsIntoCase } from "../lib/reconciliation.ts";

const env = {
  BROKERDESK_LOCAL_OCR_PROVIDER: "rapidocr_onnx",
  BROKERDESK_RAPIDOCR_PYTHON: resolve("synthetic-runtime/python.exe"),
  BROKERDESK_RAPIDOCR_MODELS: resolve("synthetic-runtime/models"),
};
const data = () => ({
  provider: "rapidocr_onnx", version: "3.10.0", runtimeVersion: "1.32.0", modelLoaded: true,
  width: 600, height: 800, txts: ["SYNTHETIC OCR TEXT"], scores: [.98],
  boxes: [[[10,20],[210,20],[210,40],[10,40]]],
});
const file = () => new File(["SYNTHETIC IMAGE DOUBLE"], "page.png", { type: "image/png" });
const reply = async () => ({ stdout: JSON.stringify(data()) });

test("default retains legacy health; RapidOCR opt-in without paths never starts a process", async () => {
  let calls = 0;
  const runner = async () => { calls++; throw Error("synthetic missing engine"); };
  const legacy = await selectedLocalOcrHealth({ env: {}, runner });
  assert.equal(legacy.provider, "local_tesseract");
  assert.equal(legacy.state, "NOT_CONFIGURED");
  calls = 0;
  const off = await selectedLocalOcrHealth({ env: { BROKERDESK_LOCAL_OCR_PROVIDER: "rapidocr_onnx" }, runner });
  assert.equal(off.state, "NOT_CONFIGURED");
  assert.equal(off.provider, "rapidocr_onnx");
  assert.equal(calls, 0);
  await assert.rejects(requestSelectedLocalOcr(file(), { env: { BROKERDESK_LOCAL_OCR_PROVIDER: "unknown" }, runner }), { code: "OCR_NOT_CONFIGURED" });
  assert.equal(calls, 0);
});
test("health double requires the pinned provider and runtime identity; failures remain offline", async () => {
  assert.equal((await rapidOcrHealth({ env, runner: reply })).state, "ONLINE");
  assert.equal((await rapidOcrHealth({ env, runner: async () => { throw Error("unavailable"); } })).state, "OFFLINE");
  assert.equal((await rapidOcrHealth({ env, runner: async () => ({ stdout: JSON.stringify({ ...data(), runtimeVersion: "different" }) }) })).state, "OFFLINE");
});
test("adapter double receives unchanged temporary bytes with bounded no-shell invocation and cleanup", async () => {
  const input = file();
  let path;
  const raw = await requestSelectedLocalOcr(input, { env, runner: async (binary, args, options) => {
    assert.equal(binary, env.BROKERDESK_RAPIDOCR_PYTHON);
    assert.equal(args[1], "--models"); assert.equal(args[2], env.BROKERDESK_RAPIDOCR_MODELS);
    path = args[4];
    assert.deepEqual(readFileSync(path), Buffer.from(await input.arrayBuffer()));
    assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 45000);
    return reply();
  } });
  assert.equal(existsSync(path), false);
  assert.equal(raw.metadata.provider, "rapidocr_onnx");
  assert.equal(raw.metadata.requiresBrokerVerification, true);
  assert.equal(raw.metadata.geometryOrientationVerified, false);
  assert.deepEqual(raw.pages[0].blocks[0].boundingBox, { x:10, y:20, width:200, height:20 });
});
test("ordinary unavailable/timeout double cleans input and releases serialization for next page", async () => {
  for (const cause of [Error("unavailable"), Object.assign(Error("timeout"), { code: "ETIMEDOUT" })]) {
    let path;
    await assert.rejects(requestRapidOcr(file(), { env, runner: async (_, args) => { path=args[4]; throw cause; } }),
      { code: cause.code === "ETIMEDOUT" ? "OCR_TIMEOUT" : "OCR_OFFLINE" });
    assert.equal(existsSync(path), false);
    assert.equal((await requestRapidOcr(file(), { env, runner: reply })).metadata.provider, "rapidocr_onnx");
  }
});
test("normal empty or incomplete geometry never becomes a successful OCR page", () => {
  assert.throws(() => rapidOcrPage({ ...data(), txts:[], scores:[], boxes:[] }), { code:"OCR_EMPTY_RESULT" });
  assert.throws(() => rapidOcrPage({ ...data(), scores:[] }));
  assert.throws(() => rapidOcrPage({ ...data(), boxes:[[[0,0]]] }));
  assert.throws(() => rapidOcrPage({ ...data(), scores:[NaN] }));
});
test("existing transport/provider double preserves explicit RapidOCR and legacy identities", async t => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  const transport = new HttpLocalTesseractTransport();
  const store = new BrowserFileStore(); store.register("page",file());
  const provider = new LocalTesseractProvider(store,transport);
  for (const id of ["rapidocr_onnx","local_tesseract"]) {
    globalThis.fetch = async () => Response.json({ ...rapidOcrPage(data()), metadata:{ provider:id } });
    const raw = await provider.extract({ fileId:"page", fileName:"page.png", mimeType:"image/png" });
    assert.equal(raw.metadata.provider,id);
    assert.equal(raw.metadata.requiresBrokerVerification,true);
  }
});
test("actual package pipeline with OCR double retains physical page 2 and mandatory review", async () => {
  const bytes = makePdf([{lines:["SYNTHETIC FIRST PAGE"]},{lines:["SYNTHETIC SCANNED PAGE ADAPTER DOUBLE"]}]);
  const original = new File([bytes], "synthetic.pdf", { type:"application/pdf" });
  const embedded = "Synthetic first page with enough ordinary embedded text to skip OCR.";
  let renderCalls = 0, ocrCalls = 0, closed = 0;
  const adapter = { async open() { return {
    pageCount:2, async embeddedPage(page) { return { page, width:600, height:800, text:page===1?embedded:"" }; },
    async embeddedText(page) { return page===1?embedded:""; },
    async renderPage(page) { assert.equal(page,2); renderCalls++; return file(); },
    async close() { closed++; },
  }; } };
  const raw = rapidOcrPage(data());
  const item = { id:"SYN",fileName:original.name,mimeType:original.type,size:original.size,documentType:"OTHER",state:"UPLOADED" };
  const result = await analyzePdfPackage(item,original,adapter,{ async extract() { ocrCalls++; return raw; } }, { maxOcrBytes:8000000,concurrency:1 });
  assert.equal(renderCalls,1); assert.equal(ocrCalls,1); assert.equal(closed,1);
  assert.equal(result.packagePages[0].extractionProvider,"embedded_pdf_text");
  assert.equal(result.packagePages[1].extractionProvider,"rapidocr_onnx");
  assert.equal(result.packagePages[1].page,2);
  assert.equal(result.packagePages[1].pageNumber,2);
  assert.equal(result.packageProgress.ocr,1);
  assert.equal(result.state,"NEEDS_REVIEW");
  const fixture = inboxRecoveryFixture(false);
  let reopened;
  try {
    const caseItem = createBlankAutoCase();
    fixture.repo.upsertCase({case:caseItem},"CREATE_CASE");
    fixture.repo.saveDocument(caseItem.case_id,result,bytes,original.name);
    fixture.db.close();
    reopened = openDatabase(fixture.paths.database);
    const repository = new LocalRepositories(reopened,fixture.paths);
    const saved = repository.listDocuments(caseItem.case_id)[0];
    assert.equal(saved.state,"NEEDS_REVIEW");
    assert.equal(saved.packagePages[1].page,2);
    assert.equal(saved.packagePages[1].extractionProvider,"rapidocr_onnx");
    assert.deepEqual(readFileSync(repository.documentPath(saved.id).path),bytes);
    const savedCase = repository.getCase(caseItem.case_id);
    assert.equal(savedCase.status,caseItem.status);
    assert.equal(savedCase.signed,false);
    assert.equal(savedCase.keyin_date_evidence,undefined);
  } finally {
    reopened?.close();
    fixture.close();
  }
});
test("RapidOCR Ownership fields remain advisory and do not upgrade Case or signing state", () => {
  const item=createBlankAutoCase();
  item.vehicles=[{id:"V",vin:"1HGBH41JXMN109186"}];
  const evidence={page:2,provider:"rapidocr_onnx"};
  const next=reconcileDocumentsIntoCase(item,[{id:"DOC",documentType:"OWNERSHIP",parsed:{
    documentId:"DOC",documentType:"OWNERSHIP",data:{vin:item.vehicles[0].vin,registeredOwner:"SYNTHETIC OWNER"},
    fieldEvidence:{vin:[evidence],registeredOwner:[evidence]},entities:[],warnings:[]
  }}]);
  assert.equal(next.status,item.status); assert.equal(next.signed,item.signed);
  assert.equal(next.vehicles[0].ownership,undefined);
  assert(next.field_sources.every(field=>field.evidenceReview && !field.appliedTargets.length));
});

// Process-local interpreter recovery must carry the matching package environment.
test("scoped runtime environment reaches health and extraction without changing parent settings", async () => {
  const before=process.env.PYTHONPATH,scoped={...env,PYTHONPATH:resolve("synthetic-packages"),PYTHONNOUSERSITE:"1"},seen=[];
  const runner=async(_binary,_args,options)=>{seen.push(options.env);return reply();};
  assert.equal((await rapidOcrHealth({env:scoped,runner})).state,"ONLINE");
  await requestRapidOcr(file(),{env:scoped,runner});
  assert.equal(seen.length,2);
  for(const child of seen){assert.equal(child.PYTHONPATH,scoped.PYTHONPATH);assert.equal(child.PYTHONNOUSERSITE,"1");assert.equal(child.PYTHONDONTWRITEBYTECODE,"1");}
  assert.equal(process.env.PYTHONPATH===before,true,"no process-wide configuration mutation");
});
