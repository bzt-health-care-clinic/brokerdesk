// Node-only adapter. Business classification and parsing remain in lib/.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { accessSync, constants } from 'node:fs';

const failure = code => Object.assign(new Error(code), {code});
export async function createNodePdfAdapter({maxPages, maxPixels}) {
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100 ||
      !Number.isInteger(maxPixels) || maxPixels < 1 || maxPixels > 16000000) throw failure('EXTRACTION_INVALID_LIMITS');
  let createCanvas, getDocument, pdfLayoutPage, packageRoot;
  try {
    ({createCanvas} = await import('@napi-rs/canvas'));
    ({getDocument} = await import('pdfjs-dist/legacy/build/pdf.mjs'));
    packageRoot = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
    accessSync(join(packageRoot,'standard_fonts','LiberationSans-Regular.ttf'), constants.R_OK);
    // Fail now if the platform-specific native binary cannot actually allocate.
    createCanvas(1,1).getContext('2d');
    ({pdfLayoutPage} = await import('../lib/pdf-layout.ts'));
  } catch (cause) { throw Object.assign(failure('EXTRACTION_DEPENDENCY_UNAVAILABLE'), {cause}); }
  const assets = folder => join(packageRoot,folder).replaceAll('\\','/')+'/';
  return {
    async open(file) {
      const task = getDocument({data:new Uint8Array(await file.arrayBuffer()),
        useSystemFonts:false, standardFontDataUrl:assets('standard_fonts'),
        cMapUrl:assets('cmaps'), cMapPacked:true, wasmUrl:assets('wasm'),
        isEvalSupported:false, stopAtErrors:true});
      let pdf;
      try {
        pdf = await task.promise;
        if (!Number.isInteger(pdf.numPages) || pdf.numPages < 1 || pdf.numPages > maxPages)
          throw failure('EXTRACTION_PAGE_LIMIT');
      } catch (cause) {
        await task.destroy().catch(()=>{});
        if(cause.code==='EXTRACTION_PAGE_LIMIT') throw cause;
        throw Object.assign(failure('EXTRACTION_PDF_UNREADABLE'),{cause});
      }
      return {
        pageCount:pdf.numPages,
        async embeddedPage(n) {
          const page=await pdf.getPage(n);
          return pdfLayoutPage((await page.getTextContent()).items,page.getViewport({scale:1}),n);
        },
        async embeddedText(n) { return (await this.embeddedPage(n)).text; },
        async isBlankPage(n) { return (await (await pdf.getPage(n)).getOperatorList()).fnArray.length===0; },
        async renderPage(n,maxBytes) {
          const page=await pdf.getPage(n),viewport=page.getViewport({scale:2});
          const width=Math.ceil(viewport.width),height=Math.ceil(viewport.height);
          if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<=0||height<=0||
             width*height>maxPixels)throw failure('EXTRACTION_RENDER_LIMIT');
          const canvas=createCanvas(width,height);
          try {
            await page.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
            const bytes=canvas.toBuffer('image/jpeg');
            if(bytes.length>maxBytes)throw failure('EXTRACTION_RENDER_LIMIT');
            return new File([bytes],`physical-page-${n}.jpg`,{type:'image/jpeg'});
          } finally { canvas.width=1;canvas.height=1; }
        },
        async close() { await pdf.destroy(); },
      };
    },
  };
}
