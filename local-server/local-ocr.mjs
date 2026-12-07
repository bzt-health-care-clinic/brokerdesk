import { localOcrHealth, requestLocalTesseract } from "./local-tesseract.mjs";
import { rapidOcrHealth, requestRapidOcr } from "./local-rapidocr.mjs";

// RapidOCR requires explicit server opt-in and separately provisioned dependencies.
export function selectedLocalOcrHealth(options = {}) {
  const env = options.env ?? process.env;
  if (env.BROKERDESK_LOCAL_OCR_PROVIDER === "rapidocr_onnx") return rapidOcrHealth(options);
  if (env.BROKERDESK_LOCAL_OCR_PROVIDER && env.BROKERDESK_LOCAL_OCR_PROVIDER !== "local_tesseract")
    return Promise.resolve({ state: "NOT_CONFIGURED", provider: "none", mode: "LOCAL_ONLY" });
  return localOcrHealth(env, options.runner);
}
export function requestSelectedLocalOcr(file, options = {}) {
  const env = options.env ?? process.env;
  if (env.BROKERDESK_LOCAL_OCR_PROVIDER === "rapidocr_onnx") return requestRapidOcr(file, options);
  if (env.BROKERDESK_LOCAL_OCR_PROVIDER && env.BROKERDESK_LOCAL_OCR_PROVIDER !== "local_tesseract")
    return Promise.reject(Object.assign(new Error("Local OCR provider is not configured."), { code: "OCR_NOT_CONFIGURED", status: 503 }));
  return requestLocalTesseract(file, options);
}
