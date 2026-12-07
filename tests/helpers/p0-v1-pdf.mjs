// Test-only PDF writer and Node PDF.js adapter. This is not BrowserPdfPageAdapter.
// Valid PDF objects/xref streams, not plain text masquerading as a PDF.
import { deflateSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { pdfLayoutPage } from '../../lib/pdf-layout.ts';
import { fileURLToPath } from 'node:url';

export function makePdf(pages) {
  const objects = [null, null, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')];
  const add = b => (objects.push(Buffer.isBuffer(b) ? b : Buffer.from(b)), objects.length);
  const stream = (dict, bytes) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${bytes.length} >>\nstream\n`), bytes, Buffer.from('\nendstream')]);
  const ids = pages.map(page => {
    let imageId, content;
    if (page.scan) {
      const canvas = createCanvas(1224, 1584), ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 1224, 1584);
      ctx.fillStyle = 'black'; ctx.font = '24px Arial';
      page.lines.forEach((line, i) => ctx.fillText(line, 72, 110 + i * 36));
      page.paint?.(ctx);
      const rgba = ctx.getImageData(0, 0, 1224, 1584).data;
      const rgb = Buffer.alloc(1224 * 1584 * 3);
      for (let i = 0; i < 1224 * 1584; i++) for (let c = 0; c < 3; c++) rgb[i * 3 + c] = rgba[i * 4 + c];
      imageId = add(stream('/Type /XObject /Subtype /Image /Width 1224 /Height 1584 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode', deflateSync(rgb)));
      content = 'q 612 0 0 792 0 0 cm /Im0 Do Q';
    } else {
      const escape = text => text.replace(/[\\()]/g, '\\$&');
      content = page.lines.map((line, i) => `BT /F1 12 Tf 1 0 0 1 36 ${737 - i * 18} Tm (${escape(line)}) Tj ET`).join('\n');
    }
    const contentId = add(stream('', Buffer.from(content)));
    return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate ${page.rotation ?? 0} /Resources << /Font << /F1 3 0 R >> ${imageId ? `/XObject << /Im0 ${imageId} 0 R >>` : ''} >> /Contents ${contentId} 0 R >>`);
  });
  objects[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>');
  objects[1] = Buffer.from(`<< /Type /Pages /Count ${ids.length} /Kids [${ids.map(id => `${id} 0 R`).join(' ')}] >>`);
  const chunks = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')], offsets = [0];
  let length = chunks[0].length;
  objects.forEach((object, i) => { offsets.push(length); const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]); chunks.push(b); length += b.length; });
  chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

export const nodePdfAdapter = {
  async open(file) {
    const pdf = await getDocument({ data: new Uint8Array(await file.arrayBuffer()), useSystemFonts: false,
      standardFontDataUrl: fileURLToPath(new URL('../../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)).replaceAll('\\', '/') }).promise;
    return {
      pageCount: pdf.numPages,
      async embeddedPage(n) { const p = await pdf.getPage(n); return pdfLayoutPage((await p.getTextContent()).items, p.getViewport({ scale: 1 }), n); },
      async embeddedText(n) { return (await this.embeddedPage(n)).text; },
      async isBlankPage(n) { return !(await (await pdf.getPage(n)).getOperatorList()).fnArray.length; },
      async renderPage(n, maxBytes) {
        const page = await pdf.getPage(n), viewport = page.getViewport({ scale: 2 });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        const bytes = canvas.toBuffer('image/jpeg');
        if (bytes.length > maxBytes) throw Error('Test rendering exceeds OCR size limit');
        return new File([bytes], `page-${n}.jpg`, { type: 'image/jpeg' });
      },
      async close() { await pdf.destroy(); },
    };
  },
};
