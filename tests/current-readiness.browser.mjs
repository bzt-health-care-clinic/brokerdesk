// Synthetic UI checks: the submission result and historical completion aren't current readiness.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const tempParent = realpathSync(tmpdir());
const root = realpathSync(mkdtempSync(join(tempParent, "brokerdesk-current-readiness-")));
assert.equal(dirname(root), tempParent);
assert.ok(basename(root).startsWith("brokerdesk-current-readiness-"));
const server = createServer((req, res) => {
  if (req.url === "/bundle.js") {
    res.setHeader("Content-Type", "text/javascript");
    return res.end(readFileSync(join(root, "bundle.js")));
  }
  res.end('<div id="root"></div><script type="module" src="/bundle.js"></script>');
});
let browser;
try {
  const entry = join(root, "entry.tsx");
  writeFileSync(entry, `
import {useState} from "react";
import {createRoot} from "react-dom/client";
import {SubmissionPanel} from ${JSON.stringify(resolve("components/submission-panel.tsx"))};
import {PreviouslyKeyedNotice} from ${JSON.stringify(resolve("components/previously-keyed-notice.tsx"))};
import {createBlankAutoCase} from ${JSON.stringify(resolve("lib/case-factories.ts"))};
const data = createBlankAutoCase();
data.case_id = "SYNTHETIC-READINESS";
data.coverage.endorsements = ["OPCF 43"];
data.vehicles = [{id:"VEH-1", vin:"SYNTHETIC12345678", purchase_condition:"used"}];
const records = [];
window.calls = [];
window.fetch = async url => {
  window.calls.push(String(url));
  if (!String(url).endsWith("/preflight")) throw Error("Unexpected API call");
  return Response.json({passed:true, blockers:[], system:"new-business", warnings:[],
    keyin_dates:{applicable:true,status:"STOP",can_continue:false,findings:[
      {status:"STOP",message:"Synthetic MVR is too old"}, {status:"PASS",message:"Synthetic quote date verified"}
    ]}});
};
function Harness() {
  const [blockers, setBlockers] = useState(["Synthetic current review is incomplete"]);
  window.clearHistoricalBlockers = () => setBlockers([]);
  return <><PreviouslyKeyedNotice status="keyed" blockers={blockers}/>
    <SubmissionPanel data={data} records={records} saveState="saved" onCaseSaved={()=>{throw Error("Unexpected write")}} onNavigate={()=>{}}/></>;
}
createRoot(document.getElementById("root")).render(<Harness/>);
`);
  await build({entryPoints:[entry],outfile:join(root,"bundle.js"),absWorkingDir:process.cwd(),
    bundle:true,format:"esm",platform:"browser",jsx:"automatic",nodePaths:[resolve("node_modules")],
    tsconfig:resolve("tsconfig.json"),define:{"process.env":"{}"}});
  await new Promise(done => server.listen(0,"127.0.0.1",done));
  browser = await chromium.launch({headless:true, ...(process.argv[3] ? {executablePath:process.argv[3]} : {channel:"chrome"})});
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("http://127.0.0.1:"+server.address().port);
  await page.getByText("Previously Keyed. The current case is not ready to key.",{exact:true}).waitFor();
  assert.equal(await page.getByText("Synthetic current review is incomplete",{exact:true}).count(),1);
  await page.evaluate(()=>window.clearHistoricalBlockers());
  await page.getByText(/Previously Keyed/).waitFor({state:"hidden"});
  await page.getByRole("button",{name:"Run intake preflight"}).click();
  await page.getByText("Intake passed (package transfer only)",{exact:true}).waitFor();
  const holds=page.getByRole("status").filter({hasText:"Key-in is blocked."});
  await holds.waitFor();
  assert.match(await holds.innerText(),/OPCF 43.*USED vehicle/);
  assert.match(await holds.innerText(),/Synthetic MVR is too old/);
  assert.doesNotMatch(await holds.innerText(),/Synthetic quote date verified/);
  assert.equal(await page.getByRole("button",{name:/Generate Submission Package/}).isEnabled(),true);
  assert.equal((await page.evaluate(()=>window.calls)).length,1);
  assert.deepEqual(errors,[]);
  console.log("PASS historical completion notice, explicit current holds, and unchanged package eligibility");
} finally {
  await browser?.close();
  await new Promise(done => server.close(done));
  rmSync(root,{force:true,recursive:true});
}
