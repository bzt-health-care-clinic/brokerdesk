// Explicit fixture authoring tool; never invoked by tests. Gold is authored input,
// never generated from parser output. Run from the repository root.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { makePdf } from './p0-v1-pdf.mjs';
const folder = 'tests/fixtures/p0-v1';
mkdirSync(folder, { recursive: true });
const common = ['BROKERDESK SYNTHETIC TEST ONLY', 'NOT VALID FOR INSURANCE', 'Named Insured: SYNTHETIC HOME PERSON', 'Quote Number: SYN-P0-001', 'Effective Date: 2026-10-16', 'Risk Address: 1 Fake Sample Road', 'Property Insured Since: 2020-06-01', 'Continuously Insured Since: 2014-04-01', 'Occupied Since: 2020-05-20'];
const app = { lines: ['HAB Application', ...common] }, quote = { lines: ['HAB Quote', ...common] };
const specs = {
  application: { pages: [app], sections: [{ type: 'HAB_APPLICATION', start: 1, end: 1 }] },
  quote: { pages: [quote], sections: [{ type: 'HAB_QUOTE', start: 1, end: 1 }] },
  scan: { pages: [{ ...app, scan: true }], sections: [{ type: 'HAB_APPLICATION', start: 1, end: 1 }] },
  mixed: { pages: [quote, { ...app, scan: true }], sections: [{ type: 'HAB_QUOTE', start: 1, end: 1 }, { type: 'HAB_APPLICATION', start: 2, end: 2 }] },
  rotated: { pages: [{ ...app, rotation: 90 }], sections: [{ type: 'HAB_APPLICATION', start: 1, end: 1 }] },
  conflict: { pages: [{ lines: ['HAB Application', 'BROKERDESK SYNTHETIC TEST ONLY', 'Named Insured: SYNTHETIC HOME PERSON', 'Effective Date: 2026-10-16', 'Effective Date: 2026-11-16', 'Risk Address: 1 Fake Sample Road'] }], sections: [{ type: 'HAB_APPLICATION', start: 1, end: 1 }] },
};
for (const [name, spec] of Object.entries(specs)) {
  const bytes = makePdf(spec.pages);
  writeFileSync(`${folder}/${name}.pdf`, bytes);
  const conflict = name === 'conflict';
  writeFileSync(`${folder}/${name}.gold.json`, JSON.stringify({ synthetic: true, file: `${name}.pdf`, sha256: createHash('sha256').update(bytes).digest('hex'), pageCount: spec.pages.length, ...spec,
    fields: conflict ? { namedInsured: { value: 'SYNTHETIC HOME PERSON', page: 1 } } : {
      namedInsured: { value: 'SYNTHETIC HOME PERSON', page: 1 }, effectiveDate: { value: '2026-10-16', page: 1 },
      riskAddress: { value: '1 Fake Sample Road', page: 1 }, propertyInsuredSince: { value: '2020-06-01', page: 1 },
      continuouslyInsuredSince: { value: '2014-04-01', page: 1 }, occupiedSince: { value: '2020-05-20', page: 1 },
    }, events: [], counts: null, amounts: null,
    conflicts: conflict ? { effectiveDate: ['2026-10-16', '2026-11-16'] } : {},
    missingFields: ['vin', 'annualPremium', 'reportedClaimCount'],
    forbiddenInferences: ['No claim history', 'Zero lifetime claims', 'A unique effectiveDate when conflicting dates occur'],
    scope: 'No VIN, counts, events or amounts are asserted by these documents. Multi-report event gold remains in the existing synthetic fixture pack.',
  }, null, 2) + '\n');
}
