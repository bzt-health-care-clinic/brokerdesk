import { captureCurrentLockOwner } from "./lock-owner-process.mjs";
import { randomUUID } from "node:crypto";

function state(db) {
  try { return !db.isOpen ? "UNAVAILABLE" : db.isTransaction === false ? "IDLE" : db.isTransaction === true ? "ACTIVE" : "UNKNOWN"; }
  catch { return "UNKNOWN"; }
}
// Short transactions only. Ownership persists after commit/connection close/crash.
// Supported: cooperating processes, one machine, one local SQLite database.
// No automatic takeover/expiry/startup cleanup or protection against external DB writers.
// Separate explicit recovery requires instance proof and an atomic audit.
function transact(db, action, write, originalError) {
  let begun = false, commitAttempted = false;
  try {
    if (state(db) !== "IDLE") throw new Error("LOCK_CONNECTION_NOT_IDLE");
    db.exec("BEGIN IMMEDIATE"); begun = true;
    const result = write();
    commitAttempted = true;
    db.exec("COMMIT");
    if (state(db) !== "IDLE") throw new Error("LOCK_COMMIT_NOT_CONFIRMED");
    return result;
  } catch (cause) {
    let rollback = "NOT_EXECUTED", rollbackError;
    if (begun && state(db) === "ACTIVE") {
      try { db.exec("ROLLBACK"); rollback = state(db) === "IDLE" ? "SUCCESS" : "UNKNOWN"; }
      catch (error) { rollback = "FAILED"; rollbackError = error; }
    }
    const error = Object.assign(new Error("Package operation lock was not confirmed; manual inspection may be required.", { cause }), {
      code: "PACKAGE_LOCK_" + action + "_FAILED", status: 409,
      diagnostic: { action, commit_outcome: commitAttempted ? "UNKNOWN" : "NOT_ATTEMPTED", rollback, connection: state(db) }
    });
    if (rollbackError) Object.defineProperty(error, "rollbackError", { value: rollbackError });
    if (originalError !== undefined) Object.defineProperty(error, "originalError", { value: originalError });
    throw error;
  }
}
export function acquirePackageOperationLock(db, packageId, operation) {
  const identity = captureCurrentLockOwner(db);
  return transact(db, "ACQUIRE", () => {
    if (typeof packageId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(packageId) || !["IMPORT","RETRY","DISCARD"].includes(operation))
      throw new Error("LOCK_INVALID_ARGUMENT");
    const ownerToken = randomUUID();
    db.prepare("INSERT INTO package_operation_locks(package_id,owner_token,operation,acquired_at) VALUES(?,?,?,?)")
      .run(packageId, ownerToken, operation, new Date().toISOString());
    if (identity) db.prepare("INSERT INTO package_operation_lock_owners(owner_token,identity_json) VALUES(?,?)").run(ownerToken, JSON.stringify(identity));
    return { package_id: packageId, owner_token: ownerToken, operation };
  });
}
// Optional originalError keeps a prior business failure separate from release failure.
export function releasePackageOperationLock(db, packageId, ownerToken, originalError) {
  return transact(db, "RELEASE", () => {
    const result = db.prepare("DELETE FROM package_operation_locks WHERE package_id=? AND owner_token=?").run(packageId, ownerToken);
    if (result.changes !== 1) throw new Error("LOCK_OWNER_MISMATCH");
    db.prepare("DELETE FROM package_operation_lock_owners WHERE owner_token=?").run(ownerToken);
    return { released: true };
  }, originalError);
}
