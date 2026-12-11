import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { build } from "esbuild";

const rendered = await build({write:false,bundle:true,platform:"node",format:"cjs",
  jsx:"automatic", tsconfig:resolve("tsconfig.json"), stdin:{resolveDir:process.cwd(),loader:"tsx",contents:`
import { renderToStaticMarkup } from "react-dom/server";
import { createBlankAutoCase } from "./lib/case-factories.ts";
import { KeyInTransferNotice } from "./components/keyin-transfer-notice.tsx";
import { PreviouslyKeyedNotice } from "./components/previously-keyed-notice.tsx";

const item = createBlankAutoCase();
item.coverage.endorsements = ["OPCF 43"];
item.vehicles = [{id:"VEH-1",vin:"SYNTHETIC12345678",purchase_condition:"used"}];
const dates = {applicable:true,can_continue:false,findings:[
  {status:"STOP",message:"Synthetic MVR is too old"},
  {status:"PASS",message:"Synthetic quote date verified"},
  {status:"REVIEW",same_day_acknowledgment_required:true,message:"Synthetic same-day review not acknowledged"}
]};
module.exports = {
  held:renderToStaticMarkup(<KeyInTransferNotice item={item} dates={dates}/>),
  clean:renderToStaticMarkup(<KeyInTransferNotice item={createBlankAutoCase()} dates={{...dates,can_continue:true}}/>),
  historic:renderToStaticMarkup(<PreviouslyKeyedNotice status="keyed" blockers={["Synthetic current review incomplete"]}/>),
  ready:renderToStaticMarkup(<PreviouslyKeyedNotice status="keyed" blockers={[]}/>),
  unkeyed:renderToStaticMarkup(<PreviouslyKeyedNotice status="incomplete" blockers={["Synthetic current review incomplete"]}/>),
};
`}});
const result = {exports:{}};
const { createRequire } = await import("node:module");
Function("module","require", rendered.outputFiles[0].text)(result,createRequire(import.meta.url));

test("intake transfer notice states independent Key-in holds and omits cleared dates",()=>{
  assert.match(result.exports.held,/separate from package transfer/);
  assert.match(result.exports.held,/OPCF 43.*USED vehicle/);
  assert.match(result.exports.held,/Synthetic MVR is too old/);
  assert.match(result.exports.held,/Synthetic same-day review not acknowledged/);
  assert.doesNotMatch(result.exports.held,/Synthetic quote date verified/);
  assert.equal(result.exports.clean,"");
});

test("a past Keyed status shows current blockers without relabeling the case",()=>{
  assert.match(result.exports.historic,/Previously Keyed.*not ready to key/);
  assert.match(result.exports.historic,/Synthetic current review incomplete/);
  assert.equal(result.exports.ready,"");
  assert.equal(result.exports.unkeyed,"");
});
