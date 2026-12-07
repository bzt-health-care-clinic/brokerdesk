/** Explicit known names only. Specialty entities retain their own rules. */
export function isIntactCarrier(value:unknown):boolean {
  const name=String(value??"").normalize("NFKC").trim().replace(/\s+/g," ").toUpperCase();
  return ["INTACT","INTACT INSURANCE","INTACT INSURANCE COMPANY"].includes(name);
}
