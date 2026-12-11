import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { openDatabase } from "./database.mjs";

test("fresh schema and recovery constraints", () => {
  const db = openDatabase(":memory:");
  try {
    const insert = db.prepare("INSERT INTO import_recovery VALUES(?,?,?,?,?,?)");
    insert.run("p","hash","absent-case","pending","stamp","stamp");
    insert.run("q","hash","other-case","complete","stamp","stamp");
    assert.equal(db.prepare("SELECT count(*) n FROM cases").get().n, 0);
    assert.throws(() => insert.run("p","hash","third","pending","s","s"), /UNIQUE/);
    assert.throws(() => insert.run("r","hash","absent-case","pending","s","s"), /UNIQUE/);
    assert.throws(() => insert.run("r","hash","third","invalid","s","s"), /CHECK/);
    for (let i=0;i<6;i++) {
      const row=["r","hash","third","pending","s","s"]; row[i]=null;
      assert.throws(() => insert.run(...row), /NOT NULL/);
    }
    assert.deepEqual(db.prepare("PRAGMA foreign_key_list(import_recovery)").all(), []);
  } finally { db.close(); }
});

test("exact Pilot schema upgrades without changing historical rows or constraints", async () => {
  const source = execFileSync("git", ["show","08e0a6d1176d15dee1d6576967ffa9f481ab0f5c:local-server/database.mjs"], {encoding:"utf8"});
  const legacy = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const dir=mkdtempSync(join(tmpdir(),"brokerdesk-m1-"));
  const path=join(dir,"synthetic.sqlite");
  let db;
  try {
    db=legacy.openDatabase(path);
    db.exec(`
      INSERT INTO cases(id,label,case_json,created_at,updated_at) VALUES('case','synthetic','{}','s','s');
      INSERT INTO imported_packages VALUES('package','hash','source','case',1,'new-business','synthetic','synthetic','s','s','{}','synthetic.bdzip');
      INSERT INTO inbox_tasks(package_id,updated_at) VALUES('package','s');
    `);
    const snapshot = () => JSON.stringify({
      packages:db.prepare("SELECT * FROM imported_packages").all(),
      inbox:db.prepare("SELECT * FROM inbox_tasks").all(),
      schema:db.prepare("SELECT type,name,sql FROM sqlite_master WHERE tbl_name IN ('imported_packages','inbox_tasks') ORDER BY name").all(),
      packageFK:db.prepare("PRAGMA foreign_key_list(imported_packages)").all(),
      inboxFK:db.prepare("PRAGMA foreign_key_list(inbox_tasks)").all()
    });
    const before=snapshot();
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='import_recovery'").get().n,0);
    db.close(); db=openDatabase(path);
    assert.equal(snapshot(),before);
    db.exec("INSERT INTO import_recovery VALUES('recovery','hash','uncreated','pending','s','s')");
    db.close(); db=openDatabase(path);
    assert.equal(snapshot(),before);
    assert.equal(db.prepare("SELECT count(*) n FROM import_recovery").get().n,1);
    assert.throws(()=>db.exec("INSERT INTO inbox_tasks(package_id,updated_at) VALUES('missing','s')"),/FOREIGN KEY/);
    assert.throws(()=>db.exec("UPDATE imported_packages SET imported_case_id='missing'"),/FOREIGN KEY/);
    assert.throws(()=>db.exec("UPDATE imported_packages SET imported_case_id=NULL"),/NOT NULL/);
    assert.throws(()=>db.exec("UPDATE imported_packages SET system='invalid'"),/CHECK/);
    assert.throws(()=>db.exec("UPDATE inbox_tasks SET status='invalid'"),/CHECK/);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
    db.exec("DELETE FROM cases WHERE id='case'");
    assert.equal(db.prepare("SELECT count(*) n FROM imported_packages").get().n,0);
    assert.equal(db.prepare("SELECT count(*) n FROM inbox_tasks").get().n,0);
  } finally { db?.close(); rmSync(dir,{recursive:true,force:true}); }
});
