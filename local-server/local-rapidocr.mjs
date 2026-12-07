import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCallback);
const worker = fileURLToPath(new URL("./rapidocr-worker.py", import.meta.url));
const provider = "rapidocr_onnx";
const maxFileBytes = 8 * 1024 * 1024;
const error = (message, code = "OCR_LOCAL_PROCESS_FAILED", status = 502) =>
  Object.assign(new Error(message), { code, status });

function config(env) {
  const python = env.BROKERDESK_RAPIDOCR_PYTHON, models = env.BROKERDESK_RAPIDOCR_MODELS;
  if (!python || !models || !isAbsolute(python) || !isAbsolute(models))
    throw error("Local RapidOCR is not configured.", "OCR_NOT_CONFIGURED", 503);
  return { python, models, env };
}
async function invoke(settings, input, runner) {
  const args = [worker, "--models", settings.models, ...(input ? ["--input", input] : ["--health"])];
  let output;
  try {
    output = await runner(settings.python, args, {
      timeout: input ? 45000 : 30000, maxBuffer: maxFileBytes, windowsHide: true, shell: false,
      env: { ...process.env, ...settings.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
  } catch (cause) {
    if (cause?.killed || cause?.code === "ETIMEDOUT")
      throw error("Local RapidOCR timed out. Review manually.", "OCR_TIMEOUT", 504);
    throw error("Local RapidOCR is unavailable. Review manually.", "OCR_OFFLINE", 503);
  }
  let result;
  try { result = JSON.parse(output.stdout); }
  catch { throw error("Local RapidOCR returned an unreadable result."); }
  if (result.provider !== provider || result.version !== "3.10.0" ||
      result.runtimeVersion !== "1.32.0" || result.modelLoaded !== true)
    throw error("Local RapidOCR returned an unsupported result.");
  return result;
}
export async function rapidOcrHealth({ env = process.env, runner = execFile } = {}) {
  const base = { provider, mode: "LOCAL_ONLY", maxFileBytes, maxConcurrentJobs: 1 };
  let settings;
  try { settings = config(env); } catch { return { ...base, state: "NOT_CONFIGURED" }; }
  try {
    const result = await invoke(settings, undefined, runner);
    return { ...base, state: "ONLINE", version: result.version, modelLoaded: true, device: "CPU", language: "en" };
  } catch { return { ...base, state: "OFFLINE" }; }
}
export function rapidOcrPage(result) {
  const { width, height, txts, scores, boxes } = result;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      width * height > 25000000 || !Array.isArray(txts) || !Array.isArray(scores) ||
      !Array.isArray(boxes) || txts.length !== scores.length || txts.length !== boxes.length ||
      txts.length > 10000)
    throw error("Local RapidOCR returned invalid page geometry.");
  const blocks = txts.map((text, index) => {
    const score = scores[index], box = boxes[index];
    if (typeof text !== "string" || !text.trim() || !Number.isFinite(score) || score < 0 || score > 1 ||
        !Array.isArray(box) || box.length !== 4 ||
        box.some(point => !Array.isArray(point) || point.length !== 2 ||
          !Number.isFinite(point[0]) || !Number.isFinite(point[1]) ||
          point[0] < 0 || point[0] > width || point[1] < 0 || point[1] > height))
      throw error("Local RapidOCR returned invalid text geometry.");
    const xs = box.map(point => point[0]), ys = box.map(point => point[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { text, confidence: score, boundingBox: { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y } };
  });
  if (!blocks.length) throw error("Local OCR found no readable text on this page.", "OCR_EMPTY_RESULT", 422);
  const text = txts.join("\n"), confidence = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  return { text, rawText: text, normalizedText: text, confidence,
    pages: [{ page: 1, pageNumber: 1, width, height, text, confidence, blocks }],
    metadata: { provider, mode: "LOCAL_ONLY", requestSucceeded: true, requiresBrokerVerification: true,
      geometryOrientationVerified: false } };
}
let queue = Promise.resolve();
export async function requestRapidOcr(file, { env = process.env, runner = execFile } = {}) {
  const settings = config(env);
  if (!(file instanceof File) || !/^image\/(?:jpeg|png)$/i.test(file.type))
    throw error("Local OCR accepts rendered JPEG or PNG pages only.", "OCR_INVALID_INPUT", 415);
  if (!file.size || file.size > maxFileBytes)
    throw error("Rendered OCR page exceeds the local 8 MB limit.", "OCR_LOCAL_SIZE_LIMIT", 413);
  const previous = queue;
  let release;
  queue = new Promise(resolve => { release = resolve; });
  await previous;
  let directory;
  try {
    directory = await mkdtemp(join(tmpdir(), "brokerdesk-rapidocr-"));
    const input = join(directory, file.type === "image/png" ? "page.png" : "page.jpg");
    await writeFile(input, Buffer.from(await file.arrayBuffer()), { flag: "wx", mode: 0o600 });
    return rapidOcrPage(await invoke(settings, input, runner));
  } finally {
    try { if (directory) await rm(directory, { recursive: true, force: true }); }
    finally { release(); }
  }
}
