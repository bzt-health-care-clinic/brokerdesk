import assert from "node:assert/strict";
import {loadLocalEnvironment} from "../../local-server/env-loader.mjs";
import {resolveUserLocalOcrDefaults} from "../../scripts/local-ocr-config.mjs";
// Exactly the ordinary launcher's cold-start selection, including compatibility preflight.
const configured={...process.env};loadLocalEnvironment({environment:configured});
const selected=await resolveUserLocalOcrDefaults(configured);
export function currentRapidOcrOptions(){
 const env={...configured,...selected};
 assert.equal(env.BROKERDESK_LOCAL_OCR_PROVIDER,"rapidocr_onnx","Real OCR tests require the approved local RapidOCR configuration.");
 return{env};
}
