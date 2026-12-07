// One normalizer for frontend rules and the plain-Node BDZIP service.
// Explicit types retain caller order; free text retains the existing frontend precedence.
/** @type {import('./insurance-types.ts').PolicyChangeTransactionType[]} */
export const POLICY_CHANGE_TRANSACTIONS = ["VEHICLE_SUBSTITUTION", "ADD_VEHICLE", "DELETE_VEHICLE", "ADD_DRIVER", "DELETE_DRIVER", "DRIVER_REASSIGNMENT", "NAME_CHANGE", "ADDRESS_CHANGE", "VEHICLE_USE_CHANGE", "ANNUAL_KM_CHANGE", "COMMUTE_CHANGE", "COVERAGE_CHANGE", "DEDUCTIBLE_CHANGE", "LESSOR_CHANGE", "LIENHOLDER_CHANGE", "PAYMENT_CHANGE", "CANCELLATION", "ENDORSEMENT_CHANGE", "OPCF16_ADD", "OPCF16_REMOVE", "OPCF16_REINSTATE", "OPCF17_ADD", "OPCF17_REMOVE", "OPCF17_REINSTATE", "OTHER_POLICY_CHANGE"];

/**
 * @param {string} finalIntent
 * @param {import('./insurance-types.ts').PolicyChangeTransactionType[]} [explicit]
 * @returns {import('./insurance-types.ts').PolicyChangeTransactionType[]}
 */
export function normalizePolicyChangeTransactions(finalIntent, explicit = []) {
  if (explicit.length) return [...new Set(explicit)];
  const text = finalIntent.toLowerCase();
  if (/replace|substitut/.test(text)) return ["VEHICLE_SUBSTITUTION"];
  if (/add.*vehicle/.test(text)) return ["ADD_VEHICLE"];
  if (/(delete|remove).*vehicle/.test(text)) return ["DELETE_VEHICLE"];
  if (/add.*driver/.test(text)) return ["ADD_DRIVER"];
  if (/(delete|remove).*driver/.test(text)) return ["DELETE_DRIVER"];
  if (/reassign.*driver|driver.*reassign/.test(text)) return ["DRIVER_REASSIGNMENT"];
  if (/name\s+change|change\s+(?:the\s+)?(?:legal\s+)?name/.test(text)) return ["NAME_CHANGE"];
  if (/address/.test(text)) return ["ADDRESS_CHANGE"];
  if (/annual.*km/.test(text)) return ["ANNUAL_KM_CHANGE"];
  if (/commut/.test(text)) return ["COMMUTE_CHANGE"];
  if (/use/.test(text)) return ["VEHICLE_USE_CHANGE"];
  if (/cancel/.test(text)) return ["CANCELLATION"];
  if (/payment|bank|credit card/.test(text)) return ["PAYMENT_CHANGE"];
  return ["OTHER_POLICY_CHANGE"];
}
