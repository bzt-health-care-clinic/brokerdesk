import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { requestRapidOcr, rapidOcrHealth } from "../local-server/local-rapidocr.mjs";
import { currentRapidOcrOptions } from "./helpers/current-local-ocr.mjs";

test("real selected RapidOCR reads a synthetic image with text and geometry", async () => {
  const options=currentRapidOcrOptions();
  const health=await rapidOcrHealth(options);
  assert.equal(health.state,"ONLINE","Real RapidOCR must be available; no skip");
  assert.equal(health.provider,"rapidocr_onnx");
  const bytes=await readFile(new URL("./synthetic-ownership.png",import.meta.url));
  const result=await requestRapidOcr(new File([bytes],"synthetic.png",{type:"image/png"}),options);
  assert.equal(result.metadata.provider,"rapidocr_onnx");
  assert.equal(result.metadata.mode,"LOCAL_ONLY");
  assert.match(result.text,/SYNTHETIC/);
  assert.match(result.text,/VIN/);
  assert(result.pages[0].blocks.length>0);
});
test("real RapidOCR rotated synthetic image remains unverified or fails empty", async () => {
  const bytes=await readFile(new URL("./synthetic-ownership-rotated.png",import.meta.url));
  try {
    const result=await requestRapidOcr(new File([bytes],"rotated.png",{type:"image/png"}),currentRapidOcrOptions());
    assert.equal(result.metadata.provider,"rapidocr_onnx");
    assert.equal(result.metadata.geometryOrientationVerified,false);
    assert.equal(result.metadata.requiresBrokerVerification,true);
  } catch(error) {
    assert.equal(error.code,"OCR_EMPTY_RESULT");
  }
});
