import { confirmedNone } from "../lib/fact-display.ts";
import { checkOwnershipCompleteness } from "../lib/rule-engine.ts";
import { openDatabase } from "../local-server/database.mjs";
import { LocalRepositories } from "../local-server/repositories.mjs";
import { inboxRecoveryFixture } from "./helpers/inbox-recovery.mjs";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { createBlankAutoCase, createBlankPolicyChangeCase, createBlankHabCase } from "../lib/case-factories.ts";
import { evaluateIntakeWarnings, checkOpcfSupport } from "../lib/intake-support-evidence.ts";

const factory = "INTAKE_OPCF43_AVAILABLE_REVIEW";
const party = "INTAKE_LESSOR_LIENHOLDER_REVIEW";
const vin1 = "SYNTHETICVIN00001";
const vin2 = "SYNTHETICVIN00002";
const vehicle = (id, vin, purchase_condition) => ({ id, vin, purchase_condition, make: "Synthetic", model: id });
const change = (types = ["ADD_VEHICLE"], targets = [{ type: "ADD_VEHICLE", subject_id: "V-2" }]) => {
  const item = createBlankPolicyChangeCase();
  item.vehicles = [vehicle("V-1", vin1, "New"), vehicle("V-2", vin2, "Brand-new")];
  item.policy_change.transaction_types = types;
  item.policy_change.requested_changes = targets;
  return item;
};
const codes = item => evaluateIntakeWarnings(item, []).map(({code,vehicle_id}) => [code,vehicle_id]);

test("adding a confirmed new vehicle suggests OPCF 43 for the added vehicle only, without changing selections", () => {
  const item = change();
  const before = structuredClone(item);
  assert.deepEqual(codes(item), [[factory,"V-2"]]);
  assert.deepEqual(item,before);
  assert.deepEqual(checkOpcfSupport(item,[]),[]);
});

test("replacement uses the target VIN; used or unknown condition does not trigger the offer", () => {
  const item = change(["VEHICLE_SUBSTITUTION"], [{ type:"VEHICLE_SUBSTITUTION", new_value:{vin:vin2} }]);
  assert.deepEqual(codes(item),[[factory,"V-2"]]);
  for (const condition of ["Used",undefined,"Not new","New to insured"]) {
    item.vehicles[1].purchase_condition=condition;
    assert.deepEqual(codes(item),[]);
  }
});

test("unidentified or duplicate targets require review, while an ordinary change has no add-vehicle reminder", () => {
  const item=change(["ADD_VEHICLE"],[]);
  assert.deepEqual(codes(item),[["INTAKE_OPCF43_IDENTITY_REVIEW",undefined]]);
  item.policy_change.vin=vin2;
  assert.deepEqual(codes(item),[[factory,"V-2"]]);
  item.vehicles[0].vin=vin2;
  assert.deepEqual(codes(item),[["INTAKE_OPCF43_IDENTITY_REVIEW",undefined]]);
  item.policy_change.transaction_types=["ADDRESS_CHANGE"];
  assert.deepEqual(codes(item),[]);
});

test("existing explicit OPCF43 on the target suppresses the offer, but OPCF43 on a different vehicle does not", () => {
  const item=change();
  item.policy_change.endorsement_changes=[{endorsement:"OPCF 43", action:"ADD", vehicle:"V-1"}];
  assert.deepEqual(codes(item),[[factory,"V-2"]]);
  item.policy_change.endorsement_changes[0].vehicle="V-2";
  assert.deepEqual(codes(item),[]);
  assert(checkOpcfSupport(item,[]).some(issue=>issue.code==="INTAKE_OPCF43_PROOF"));
});

test("lease and lienholder produce an important non-blocking reminder independently of purchase condition", () => {
  const item=change();
  item.vehicles[0].leased=true;
  item.vehicles[1].purchase_condition="Used";
  item.vehicles[1].ownership={vin:vin2,lienholder:{name:"Synthetic Lender",address:""}};
  assert.deepEqual(codes(item),[[party,"V-1"],[party,"V-2"]]);
  const messages=evaluateIntakeWarnings(item,[]).map(x=>x.message);
  assert.match(messages[0],/Important:.*lessor.*whether OPCF 43 is required/);
  assert.match(messages[1],/Important:.*lienholder.*whether OPCF 43 is required/);
  assert.deepEqual(checkOpcfSupport(item,[]),[]);
});

test("new auto can show both reminders and a home case cannot show vehicle reminders", () => {
  const item=createBlankAutoCase();
  item.vehicles=[{...vehicle("V-1",vin1,"New"),leased:true}];
  assert.deepEqual(codes(item),[[party,"V-1"],[factory,"V-1"]]);
  const home=createBlankHabCase();
  home.vehicles=item.vehicles;
  assert.deepEqual(codes(home),[]);
});

test("do not suggest OPCF43 again when the requested vehicle was declined or ineligible", () => {
  const item=change();
  for (const new_status of ["DECLINED","NOT_ELIGIBLE"]) {
    item.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"ADD",new_status,vehicle:"V-2"}];
    assert.deepEqual(codes(item),[]);
  }
});


test("actual replacement keeps old refusal in history without suppressing the current VIN", () => {
  const item = change(["VEHICLE_SUBSTITUTION"], [{type:"VEHICLE_SUBSTITUTION",subject_id:"V-2",new_value:{vin:vin2}}]);
  const decisions = item.policy_change.endorsement_changes = [
    {endorsement:"OPCF 43",action:"ADD",new_status:"DECLINED",vehicle:"V-2"},
    {endorsement:"OPCF 43",action:"REMOVE",vehicle:vin1},
    {endorsement:"OPCF 43",action:"REMOVE"},
  ];
  const saved = structuredClone(item);
  assert.deepEqual(codes(item),[[factory,"V-2"]]);
  assert.deepEqual(item,saved);
  decisions.push({endorsement:"OPCF 43",action:"ADD",new_status:"NOT_ELIGIBLE",vehicle:vin2.toLowerCase()});
  assert.deepEqual(codes(item),[]);
});

test("in-place replacement offers OPCF43 after a VIN change, but a non-substitution correction retains its decision", () => {
  const item = change(["VEHICLE_SUBSTITUTION"], [{type:"VEHICLE_SUBSTITUTION",subject_id:"V-1",previous_value:vin1,new_value:vin2}]);
  item.vehicles = [item.vehicles[0]];
  item.policy_change.endorsement_changes = [{endorsement:"OPCF 43",action:"ADD",new_status:"DECLINED",vehicle:"V-1"}];
  assert.deepEqual(codes(item),[["INTAKE_OPCF43_IDENTITY_REVIEW",undefined]]); // The proposed VIN is not yet the saved vehicle: review, never offer to the old VIN.
  item.vehicles[0].vin = vin2;
  assert.deepEqual(codes(item),[[factory,"V-1"]]);
  item.policy_change.transaction_types = ["ADD_VEHICLE"];
  item.policy_change.requested_changes[0].type = "ADD_VEHICLE"; // E.g. correcting a typo during an add.
  assert.deepEqual(codes(item),[]);
});

test("lease and lienholder on the same VIN identify missing or conflicting names without changing coverage", () => {
  const item = change();
  item.vehicles[1].leased = true;
  item.vehicles[1].lienholder = {name:" ",address:"Synthetic street"};
  const find = () => evaluateIntakeWarnings(item,[]).find(w=>w.code===party);
  assert.equal(find().vehicle_id,"V-2");
  assert.match(find().message,new RegExp(vin2));
  assert.match(find().message,/Lessor name is missing.*Lienholder name is missing/);
  item.vehicles[1].lessor = {name:"Test Lessor A",address:""};
  item.vehicles[1].lienholder.name = "Test Lender A";
  item.vehicles[1].ownership = {vin:vin2,lessor:{name:"test  lessor a",address:""},lienholder:{name:"Test Lender B",address:""}};
  assert.match(find().message,/Lienholder names conflict between the vehicle record and Ownership/);
  assert.doesNotMatch(find().message,/Lessor names conflict|Lessor name is missing/);
  assert.deepEqual(checkOpcfSupport(item,[]),[]);
});

const identity = "INTAKE_OPCF43_IDENTITY_REVIEW";
const replacement = () => {
  const item=change(["VEHICLE_SUBSTITUTION"],[{type:"VEHICLE_SUBSTITUTION",subject_id:"V-1",previous_value:vin1,new_value:{vin:vin2}}]);
  item.vehicles=[vehicle("V-1",vin2,"New")];
  return item;
};
const target = vin => ({vehicle_key:"V-1",vehicle_vin:vin,verified_by:"SYNTHETIC BROKER",verified_at:"2026-11-27T00:00:00Z"});

test("replacement positive choices require current VIN rather than a reused row ID or old VIN",()=>{
  const item=replacement();
  for(const vehicle of [undefined,"V-1",vin1]){
    item.policy_change.endorsement_changes=vehicle===undefined?[]:[{endorsement:"OPCF 43",action:"ADD",vehicle}];
    const before=structuredClone(item);
    assert.deepEqual(codes(item),[[factory,"V-1"]],String(vehicle));
    assert.deepEqual(item,before);
  }
  item.policy_change.endorsement_changes=[{endorsement:"opcf–43",action:"ADD",vehicle:"  "+vin2.toLowerCase()+" "}];
  assert.deepEqual(codes(item),[]);
});

test("replacement policy-level selection needs a current formal key-and-VIN target",()=>{
  const item=replacement();item.coverage.endorsements=["OPCF 43"];
  assert.deepEqual(codes(item),[[factory,"V-1"]]);
  item.intake_opcf43_vehicle_target=target(vin1);
  assert.deepEqual(codes(item),[[factory,"V-1"]]);
  item.intake_opcf43_vehicle_target=target(vin2.toLowerCase());
  assert.deepEqual(codes(item),[]);
  item.intake_opcf43_vehicle_target.verified_by="";
  assert.deepEqual(codes(item),[[factory,"V-1"]]);
});

test("a formal target without policy selection does not itself select OPCF43",()=>{
  const item=replacement();item.intake_opcf43_vehicle_target=target(vin2);
  assert.deepEqual(codes(item),[[factory,"V-1"]]);
});

test("VIN-only correction retains ordinary ID selection and a different vehicle cannot suppress a replacement offer",()=>{
  const item=replacement();
  item.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"ADD",vehicle:vin1}];
  item.vehicles.push(vehicle("V-2",vin1,"New"));
  assert.deepEqual(codes(item),[[factory,"V-1"]]);
  item.policy_change.transaction_types=["ADD_VEHICLE"];item.policy_change.requested_changes[0].type="ADD_VEHICLE";
  item.policy_change.endorsement_changes[0].vehicle="  v-1  ";
  assert.deepEqual(codes(item),[]);
});

test("current VIN selection and refusal conflict requires review without inferring a decision",()=>{
  for(const refusal of [{action:"REMOVE"},{action:"ADD",new_status:"DECLINED"},{action:"ADD",new_status:"NOT_ELIGIBLE"}]){
    const item=replacement();
    item.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"ADD",vehicle:vin2},{endorsement:"OPCF 43",...refusal,vehicle:vin2}];
    const warnings=evaluateIntakeWarnings(item,[]);
    assert.deepEqual(warnings.map(w=>w.code),[identity]);assert.match(warnings[0].message,/manual.*conflict/i);
  }
});

test("policy choice bound to current formal target conflicts with a current explicit refusal",()=>{
  const item=replacement();item.coverage.endorsements=["OPCF 43"];item.intake_opcf43_vehicle_target=target(vin2);
  item.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"REMOVE",vehicle:vin2}];
  assert.deepEqual(codes(item),[[identity,"V-1"]]);
});

test("conflicting target ID and new VIN, or duplicate VIN, require manual review without an offer",()=>{
  const item=replacement();item.vehicles.push(vehicle("V-2",vin1,"New"));
  item.policy_change.requested_changes[0].new_value={vin:vin1};
  assert(evaluateIntakeWarnings(item,[]).some(w=>w.code===identity&&/manual/i.test(w.message)));
  assert(!codes(item).some(([code])=>code===factory));
  item.policy_change.requested_changes[0].new_value={vin:vin2};item.vehicles[1].vin=vin2;
  item.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"ADD",vehicle:vin2}];
  assert(evaluateIntakeWarnings(item,[]).some(w=>w.code===identity));
  assert(!codes(item).some(([code])=>code===factory));
});

test("an identifier colliding with another vehicle VIN cannot prove current selection",()=>{
  const item=replacement();item.vehicles.push(vehicle(vin2,vin1,"New"));
  item.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"ADD",vehicle:vin2}];
  assert(codes(item).some(([code])=>code===identity));assert(!codes(item).some(([code])=>code===factory));
});

for(const role of ["lessor","lienholder"])test(role+": missing names stay local, name formatting normalizes, true conflict stays visible",()=>{
  const item=change(["ADDRESS_CHANGE"],[]);item.vehicles[0].leased=role==="lessor";
  item.vehicles[0][role]={name:"",address:"Synthetic street"};
  item.vehicles[1][role]={name:"SYNTHETIC OTHER PARTY",address:"Other synthetic street"};
  const find=()=>evaluateIntakeWarnings(item,[]).find(w=>w.vehicle_id==="V-1"&&w.code===party);
  assert.match(find().message,/name is missing/); // Never borrow the other car's name.
  item.vehicles[0][role].name="Synthetic Finance, Inc.";
  item.vehicles[0].ownership={vin:vin1,[role]:{name:"  synthetic   finance inc  ",address:""}};
  assert.doesNotMatch(find().message,/names conflict/);
  item.vehicles[0].ownership[role].name="Synthetic Different Finance";
  assert.match(find().message,/names conflict/);
  assert(!codes(item).some(([code])=>code===factory));assert.deepEqual(checkOpcfSupport(item,[]),[]);
});

for(const role of ["lessor","lienholder"])test(role+": undeclared role and missing VIN stay explicit and update after correction",()=>{
  const item=change(["ADDRESS_CHANGE"],[]);item.vehicles=[vehicle("V-1","","Used")];
  item.vehicles[0][role]={name:"",address:"Synthetic road"};
  const find=()=>evaluateIntakeWarnings(item,[]).find(w=>w.code===party);
  assert.match(find().message,/VIN not recorded/);assert.match(find().message,/name is missing/);
  assert.match(find().message,/manual.*identity/i);
  item.vehicles[0].vin=vin2;item.vehicles[0][role].name="Synthetic Finance";
  assert.match(find().message,new RegExp(vin2));assert.doesNotMatch(find().message,/VIN not recorded|name is missing|manual.*identity/i);
});

test("Ownership VIN mismatch never silently certifies the financial party belongs to the current vehicle",()=>{
  const item=change(["ADDRESS_CHANGE"],[]);item.vehicles[0].ownership={vin:vin2,lessor:{name:"Synthetic Lessor",address:""}};
  const warning=evaluateIntakeWarnings(item,[]).find(w=>w.code===party);
  assert.match(warning.message,/manual.*identity/i);assert.match(warning.message,/Ownership VIN/i);
  assert.deepEqual(checkOpcfSupport(item,[]),[]);
});


test("a current VIN decision survives old historical opposite decisions and normalized new condition",()=>{
  const item=replacement();item.vehicles[0].purchase_condition=" brand new ";
  item.policy_change.endorsement_changes=[{endorsement:"43",action:"ADD",vehicle:vin2},{endorsement:"OPCF 43",action:"REMOVE",vehicle:"V-1"}];
  assert.deepEqual(codes(item),[]);
  item.policy_change.endorsement_changes=[{endorsement:"43",action:"REMOVE",vehicle:vin2},{endorsement:"OPCF 43",action:"ADD",vehicle:"V-1"}];
  assert.deepEqual(codes(item),[]);
});

test("each financial role is independently named on the same car without treating either as mandatory OPCF43",()=>{
  const item=change(["ADDRESS_CHANGE"],[]);item.vehicles=[vehicle("V-1",vin1,"Used")];
  item.vehicles[0].leased=true;item.vehicles[0].lessor={name:"Synthetic Lessor",address:""};
  item.vehicles[0].lienholder={name:"",address:"Synthetic road"};
  let message=evaluateIntakeWarnings(item,[])[0].message;
  assert.match(message,/Lienholder name is missing/);assert.doesNotMatch(message,/Lessor name is missing/);
  item.vehicles[0].lessor.name="";item.vehicles[0].lienholder.name="Synthetic Lender";
  message=evaluateIntakeWarnings(item,[])[0].message;
  assert.match(message,/Lessor name is missing/);assert.doesNotMatch(message,/Lienholder name is missing/);
  const before=structuredClone(item);assert.deepEqual(checkOpcfSupport(item,[]),[]);assert.deepEqual(item,before);
});

test("an inconsistent transaction snapshot cannot be outweighed by another row for the same car",()=>{
  const item=replacement();item.policy_change.requested_changes.push({type:"VEHICLE_SUBSTITUTION",subject_id:"V-1",new_value:{vin:vin1}});
  item.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"ADD",vehicle:vin2}];
  assert.deepEqual(codes(item),[[identity,undefined]]);
});


test("a formal target whose ID and VIN point to different current cars requires review in either direction",()=>{
  for(const [vehicle_key,vehicle_vin] of [["V-1",vin1],["V-2",vin2]]){
    const item=replacement();item.vehicles.push(vehicle("V-2",vin1,"Used"));item.coverage.endorsements=["OPCF 43"];
    item.intake_opcf43_vehicle_target={...target(vehicle_vin),vehicle_key};
    item.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"ADD",vehicle:vin2}];
    assert.deepEqual(codes(item),[[identity,"V-1"],[identity,"V-2"]],vehicle_key); // Both sides of the contradictory formal assignment require review.
  }
});


const partyWarning = item => evaluateIntakeWarnings(item,[]).find(w=>w.code===party);
const financialChange = () => {
  const item=change(["ADDRESS_CHANGE"],[]);item.vehicles=[vehicle("V-1",vin1,"Used")];return item;
};
const ownerParties = vin => ({vin,leased:true,lessor:{name:"SYNTHETIC OWNER LESSOR",address:"Synthetic road"},lienholder:{name:"SYNTHETIC OWNER LENDER",address:"Synthetic road"}});

test("mismatched Ownership never supplies a leased vehicle's missing lessor or invents its lienholder",()=>{
  const item=financialChange();item.vehicles[0].leased=true;item.vehicles[0].ownership=ownerParties(vin2);
  const before=structuredClone(item),warning=partyWarning(item);
  assert.match(warning.message,/Lessor name is missing/);
  assert.match(warning.message,/Ownership VIN.*inconsistent/i);
  assert.match(warning.message,/unverified.*not.*adopted/i);
  assert.doesNotMatch(warning.message,/Confirm and list the lessor and lienholder|SYNTHETIC OWNER/);
  assert.deepEqual(item,before);assert.deepEqual(checkOpcfSupport(item,[]),[]);
});

test("Ownership conflict remains visible without any directly known contractual role",()=>{
  const item=financialChange();item.vehicles[0].ownership=ownerParties(vin2);
  const warning=partyWarning(item);assert(warning);
  assert.match(warning.message,/Ownership VIN.*inconsistent/i);
  assert.doesNotMatch(warning.message,/Confirm and list the|Lessor name is missing|Lienholder name is missing|SYNTHETIC OWNER/);
});

for(const [vehicleVin,ownershipVin] of [[vin1,""],["",vin1],["",""]])test("unverified Ownership parties stay separate when either VIN is missing: "+(vehicleVin?"current known":"current missing")+" / "+(ownershipVin?"Ownership known":"Ownership missing"),()=>{
  const item=financialChange();item.vehicles[0].vin=vehicleVin;item.vehicles[0].leased=true;item.vehicles[0].ownership=ownerParties(ownershipVin);
  const message=partyWarning(item).message;
  assert.match(message,/unverified/i);assert.match(message,/VIN.*missing/i);
  assert.match(message,/Lessor name is missing/);
  assert.doesNotMatch(message,/inconsistent|Confirm and list the lessor and lienholder|SYNTHETIC OWNER/);
});

test("matching unique VIN adopts Ownership roles and names, including after an ordinary correction",()=>{
  const item=financialChange();item.vehicles[0].leased=true;item.vehicles[0].ownership=ownerParties(vin2);
  assert.match(partyWarning(item).message,/Lessor name is missing/);
  item.vehicles[0].ownership.vin="  "+vin1.toLowerCase()+"  ";
  const before=structuredClone(item),message=partyWarning(item).message;
  assert.match(message,/Confirm and list the lessor and lienholder/);
  assert.doesNotMatch(message,/name is missing|unverified|inconsistent|names conflict/);
  assert.deepEqual(item,before);
});

test("missing directly known names stay separate even when wrong Ownership has both names",()=>{
  const item=financialChange();item.vehicles[0].leased=true;item.vehicles[0].lienholder={name:"",address:"Synthetic lender street"};item.vehicles[0].ownership=ownerParties(vin2);
  assert.match(partyWarning(item).message,/Lessor name is missing.*Lienholder name is missing/);
  item.vehicles[0].lessor={name:"Synthetic directly known lessor",address:""};
  assert.match(partyWarning(item).message,/Lienholder name is missing/);assert.doesNotMatch(partyWarning(item).message,/Lessor name is missing|names conflict/);
  item.vehicles[0].lessor.name="";item.vehicles[0].lienholder.name="Synthetic directly known lender";
  assert.match(partyWarning(item).message,/Lessor name is missing/);assert.doesNotMatch(partyWarning(item).message,/Lienholder name is missing|names conflict/);
});

test("duplicate VIN prevents adopting Ownership roles and does not assert a lienholder exists or does not exist",()=>{
  const item=financialChange();item.vehicles.push(vehicle("V-2",vin1,"Used"));item.vehicles[0].ownership=ownerParties(vin1);
  const message=partyWarning(item).message;
  assert.match(message,/not unique|non-unique/i);assert.match(message,/unverified/i);
  assert.doesNotMatch(message,/Confirm and list the|No lienholder|Lessor name is missing|SYNTHETIC OWNER/);
});

test("a VIN conflict without Ownership parties is still material evidence to review",()=>{
  const item=financialChange();item.vehicles[0].ownership={vin:vin2,received:true,lessor:null,lienholder:null};
  assert.match(partyWarning(item).message,/Ownership VIN.*inconsistent/i);
  assert.doesNotMatch(partyWarning(item).message,/Confirm and list the|Lessor name is missing|Lienholder name is missing/);
});

test("absence of any contractual facts does not invent a financial role",()=>{
  const item=financialChange();assert.equal(partyWarning(item),undefined);
  item.vehicles[0].ownership={vin:vin1,received:true,leased:null,lessor:null,lienholder:null};
  assert.equal(partyWarning(item),undefined);
});


// Each reload closes and reopens SQLite. No trusted status is injected into a
// client update; formal OPCF assignment uses its existing repository service.
function persistedAdvisoryFixture(t,draft) {
  const f=inboxRecoveryFixture(false);let db=f.db,repo=f.repo;
  t.after(()=>{if(db.isOpen)db.close();f.close();});
  const reload=()=>{db.close();db=openDatabase(f.paths.database);repo=new LocalRepositories(db,f.paths);return repo.getCase(draft.case_id);};
  const save=item=>{repo.upsertCase({case:item},repo.getCase(item.case_id)?"UPDATE_CASE":"CREATE_CASE");return reload();};
  return {get repo(){return repo;},reload,save,initial:save(draft)};
}
const correctedVin = () => {
  const item=replacement();item.policy_change.requested_action="Correct recorded VIN";
  item.policy_change.transaction_types=["OTHER_POLICY_CHANGE"];
  item.policy_change.requested_changes[0].type="OTHER_POLICY_CHANGE";
  item.policy_change.requested_changes[0].field="vin";return item;
};
const decisionStates=[
  ["Selected",{action:"ADD",new_status:"REQUESTED"}],
  ["Declined",{action:"ADD",new_status:"DECLINED"}],
  ["Not Eligible",{action:"ADD",new_status:"NOT_ELIGIBLE"}],
  ["Remove",{action:"REMOVE",new_status:"REMOVED"}],
];
for(const [intent,create] of [["actual replacement",replacement],["VIN correction",correctedVin]]){
  for(const [status,fields] of decisionStates)test("persisted OPCF43 "+intent+" / "+status+" keeps current VIN, history and policy-level scope separate",t=>{
    const f=persistedAdvisoryFixture(t,create());
    for(const [scope,vehicleRef] of [["current",vin2],["old",vin1],["ID","V-1"],["policy",undefined]]){
      const draft=f.repo.getCase(f.initial.case_id);
      const row={endorsement:"OPCF 43",...fields,...(vehicleRef?{vehicle:vehicleRef}:{}),reason:"Synthetic ordinary "+scope+" decision"};
      draft.policy_change.endorsement_changes=[row];const loaded=f.save(draft),before=structuredClone(loaded);
      const warnings=evaluateIntakeWarnings(loaded,[]);
      assert.equal(warnings.some(w=>w.code===factory),intent==="actual replacement"&&scope!=="current",scope);
      assert(!warnings.some(w=>w.code===identity));
      assert.deepEqual(loaded.policy_change.endorsement_changes,[row]);assert.deepEqual(loaded,before);
      assert.deepEqual(f.repo.getCase(loaded.case_id),before);
    }
  });
  test("persisted OPCF43 "+intent+" / an unassigned policy selection remains distinct from a formal target",t=>{
    const item=create();item.coverage.endorsements=["OPCF 43"];const f=persistedAdvisoryFixture(t,item);
    assert.equal(f.initial.intake_opcf43_vehicle_target,undefined);
    assert.equal(codes(f.initial).some(([code])=>code===factory),intent==="actual replacement");
    assert.deepEqual(f.initial.coverage.endorsements,["OPCF 43"]);
  });
  test("persisted formal OPCF43 "+intent+" target cannot bypass conflicting Ownership or duplicate VIN",t=>{
    const item=create();item.coverage.endorsements=["OPCF 43"];item.vehicles.push(vehicle("V-2","SYNTHETICVIN00003","Used"));
    const f=persistedAdvisoryFixture(t,item);f.repo.saveIntakeOpcf43Target(item.case_id,{vehicleKey:"V-1",verified:true});
    let loaded=f.reload();assert.equal(loaded.intake_opcf43_vehicle_target.vehicle_key,"V-1");assert.equal(loaded.intake_opcf43_vehicle_target.vehicle_vin,vin2);assert.deepEqual(codes(loaded),[]);
    // A valid formal policy target remains an actual selection even if another
    // car also has an explicit selection. Its current refusal is a conflict.
    loaded.policy_change.endorsement_changes=[{endorsement:"OPCF 43",action:"ADD",vehicle:"SYNTHETICVIN00003"},{endorsement:"OPCF 43",action:"REMOVE",vehicle:vin2}];
    loaded=f.save(loaded);assert(loaded.intake_opcf43_vehicle_target);
    assert(evaluateIntakeWarnings(loaded,[]).some(w=>w.code===identity&&w.vehicle_id==="V-1"&&/conflict/i.test(w.message)));
    loaded.policy_change.endorsement_changes=[];loaded=f.save(loaded);
    // A different, unselected car's association issue does not acquire the
    // current car's formal OPCF target merely because policy coverage lists 43.
    loaded.vehicles[1].ownership={vin:vin1,received:true};loaded=f.save(loaded);
    assert(!codes(loaded).some(([code])=>code===identity));
    assert(partyWarning(loaded));delete loaded.vehicles[1].ownership;loaded=f.save(loaded);
    loaded.vehicles[0].ownership={vin:vin1,received:true};loaded=f.save(loaded);
    assert(loaded.intake_opcf43_vehicle_target); // The ordinary saved target is still present.
    let review=evaluateIntakeWarnings(loaded,[]).find(w=>w.code===identity);
    assert(review,"formal target must not hide inconsistent source identity");assert.match(review.message,/OPCF 43/);assert(!codes(loaded).some(([code])=>code===factory));
    loaded.vehicles[0].ownership.vin=vin2;loaded=f.save(loaded);assert(!codes(loaded).some(([code])=>code===identity));
    loaded.vehicles[1].vin=vin2;loaded=f.save(loaded);
    review=evaluateIntakeWarnings(loaded,[]).find(w=>w.code===identity);assert(review,"duplicate VIN remains a pending review");assert.match(review.message,/OPCF 43/);assert(!codes(loaded).some(([code])=>code===factory));
  });
  test("persisted OPCF43 "+intent+" keeps each current selected/refused conflict pending manual review",t=>{
    const f=persistedAdvisoryFixture(t,create());
    for(const [status,fields] of decisionStates.slice(1)){
      const draft=f.repo.getCase(f.initial.case_id);draft.policy_change.endorsement_changes=[
        {endorsement:"OPCF 43",action:"ADD",new_status:"REQUESTED",vehicle:vin2},
        {endorsement:"OPCF 43",...fields,vehicle:vin2},
      ];const loaded=f.save(draft),before=structuredClone(loaded),review=evaluateIntakeWarnings(loaded,[]).find(w=>w.code===identity);
      assert(review,status);assert.match(review.message,/OPCF 43.*conflict|conflict.*OPCF 43/i);assert(!codes(loaded).some(([code])=>code===factory));assert.deepEqual(loaded,before);
    }
  });
}

test("persisted Ownership mismatch and later correction preserve the original attachment and known lease",t=>{
  const item=financialChange();item.vehicles[0].leased=true;item.vehicles[0].ownership=ownerParties(vin2);
  const f=persistedAdvisoryFixture(t,item),bytes=readFileSync(new URL('./fixtures/p0-v1/application.pdf',import.meta.url));
  f.repo.saveDocument(item.case_id,{id:"SYN_OWN",fileName:"synthetic-ownership.pdf",mimeType:"application/pdf",size:bytes.length,documentType:"OWNERSHIP",state:"PARSED",
    classification:{documentType:"OWNERSHIP",confidence:1,reason:"Synthetic advisory fixture"}},bytes,"synthetic-ownership.pdf");
  let loaded=f.reload();const records=f.repo.listDocuments(item.case_id),storedPath=f.repo.documentPath("SYN_OWN").path;
  assert.match(partyWarning(loaded).message,/Lessor name is missing/);assert.doesNotMatch(partyWarning(loaded).message,/Confirm and list the lessor and lienholder/);
  assert.deepEqual(f.repo.listDocuments(item.case_id),records);assert.deepEqual(readFileSync(storedPath),bytes);
  loaded.vehicles[0].ownership.vin=vin1;loaded=f.save(loaded);
  assert.match(partyWarning(loaded).message,/Confirm and list the lessor and lienholder/);assert.doesNotMatch(partyWarning(loaded).message,/name is missing|inconsistent|unverified/);
  assert.equal(loaded.vehicles[0].leased,true);assert.deepEqual(f.repo.listDocuments(item.case_id),records);assert.deepEqual(readFileSync(storedPath),bytes);
});


const lienholderNoneKey="vehicles.0.lienholder.none";
const assertNotConfirmedNone = loaded => {
  assert.notEqual(loaded.factConfirmations?.[lienholderNoneKey]?.confirmed,true);
  assert.equal(confirmedNone(loaded,lienholderNoneKey),"NOT CONFIRMED");
  assert(!evaluateIntakeWarnings(loaded,[]).some(w=>/no lienholder|lienholder.*confirmed none|confirmed.*no lienholder/i.test(w.message)));
};

test("lienholder boundary: unknown survives save/reopen without becoming confirmed none",t=>{
  const initial=financialChange();initial.vehicles[0].leased=false;initial.vehicles[0].owned=true;
  const f=persistedAdvisoryFixture(t,initial);
  for(const variant of ["not recorded","empty name","space-only name","default false","missing Ownership VIN","missing vehicle VIN","wrong Ownership"]){
    const item=financialChange();item.case_id=initial.case_id;item.vehicles[0].leased=false;item.vehicles[0].owned=true;
    const owner={received:true,vin:vin1,leased:false,lessor:null,lienholder:null,address:"1 Synthetic street"};
    item.vehicles[0].ownership=owner;
    if(variant==="not recorded")delete item.vehicles[0].lienholder;
    if(variant==="empty name"||variant==="space-only name")item.vehicles[0].lienholder=owner.lienholder={name:variant==="empty name"?"":"  ",address:""};
    if(variant==="default false")item.factConfirmations={[lienholderNoneKey]:{confirmed:false}};
    if(variant==="missing Ownership VIN")owner.vin="";
    if(variant==="missing vehicle VIN")item.vehicles[0].vin="";
    if(variant==="wrong Ownership"){
      owner.vin=vin2;owner.lienholder={name:"SYNTHETIC OTHER VEHICLE LENDER",address:"Synthetic road"};
    }
    const loaded=f.save(item),before=structuredClone(loaded);assertNotConfirmedNone(loaded);
    assert.deepEqual(loaded,before);assert.deepEqual(f.repo.getCase(loaded.case_id),before);
    if(variant==="space-only name") {
      // This boundary does not require a new completeness alert: blank content
      // must remain unconfirmed and must not establish a known party or none.
      assert(!evaluateIntakeWarnings(loaded,[]).some(w=>/Confirm and list the lienholder/.test(w.message)));
      assert.equal(loaded.vehicles[0].ownership.lienholder.name.trim(),"");
    } else if(variant!=="wrong Ownership")assert(checkOwnershipCompleteness(loaded).some(w=>/Lienholder status is unknown/.test(w.message)),variant);
    else {
      const message=partyWarning(loaded).message;
      assert.match(message,/unverified.*not.*adopted/i);
      assert.doesNotMatch(message,/Confirm and list the lienholder|SYNTHETIC OTHER VEHICLE LENDER|No lienholder/);
      assert.equal(loaded.vehicles[0].lienholder,undefined); // Exclusion never writes an absence fact.
    }
  }
});

test("lienholder boundary: explicitly recorded party and explicitly confirmed none remain distinct",t=>{
  const item=financialChange();item.vehicles[0].ownership={received:true,vin:vin1,leased:false,lessor:null,lienholder:{name:"SYNTHETIC CURRENT LENDER",address:"Synthetic road"}};
  const f=persistedAdvisoryFixture(t,item);let loaded=f.initial;
  assert.equal(loaded.vehicles[0].ownership.lienholder.name,"SYNTHETIC CURRENT LENDER");assertNotConfirmedNone(loaded);
  assert.match(partyWarning(loaded).message,/Confirm and list the lienholder/);
  loaded.vehicles[0].ownership.lienholder=null;
  loaded.factConfirmations={[lienholderNoneKey]:{confirmed:true,by:"Synthetic Broker",at:"2026-11-27T00:00:00Z"}};
  loaded=f.save(loaded);const before=structuredClone(loaded);
  assert.equal(confirmedNone(loaded,lienholderNoneKey),"None");
  assert(!checkOwnershipCompleteness(loaded).some(w=>/Lienholder status is unknown/.test(w.message)));
  evaluateIntakeWarnings(loaded,[]);assert.deepEqual(loaded,before);assert.equal(f.repo.getCase(loaded.case_id).factConfirmations[lienholderNoneKey].confirmed,true);
});

// Keep the actual substitution transaction while correcting its proposed new
// VIN. This is not a fresh, unrelated OTHER_POLICY_CHANGE fixture.
const finalNewVin="SYNTHETICVIN00003";
for(const [status,oldFields] of decisionStates)test("full saved replacement then new-VIN correction / old "+status+" never regains the new vehicle",t=>{
  for(const reference of ["V-1",vin1,undefined])for(const hasApplicableDecision of [false,true]){
    const old=financialChange();old.policy_change.transaction_types=["ENDORSEMENT_CHANGE"];
    old.policy_change.requested_action="Existing vehicle endorsement";
    const oldDecision={endorsement:"OPCF 43",...oldFields,...(reference?{vehicle:reference}:{}),reason:"Synthetic old vehicle decision"};
    old.policy_change.endorsement_changes=[oldDecision];const f=persistedAdvisoryFixture(t,old);
    let loaded=f.initial;assert.deepEqual(loaded.policy_change.endorsement_changes,[oldDecision]);
    loaded.vehicles[0].vin=vin2;loaded.vehicles[0].purchase_condition="New";
    loaded.policy_change.transaction_types=["VEHICLE_SUBSTITUTION"];loaded.policy_change.requested_action="Replace vehicle";
    loaded.policy_change.requested_changes=[{id:"SYN_REPLACE",type:"VEHICLE_SUBSTITUTION",subject_id:"V-1",previous_value:{vin:vin1},new_value:{vin:vin2}}];
    loaded=f.save(loaded);assert(codes(loaded).some(([code])=>code===factory),String(reference));
    const currentDecision={endorsement:"OPCF 43",...(status==="Selected"?{action:"ADD",new_status:"DECLINED"}:{action:"ADD",new_status:"ADDED"}),vehicle:finalNewVin,reason:"Synthetic decision expressly for the correct new VIN"};
    if(hasApplicableDecision){
      loaded.policy_change.endorsement_changes.push(currentDecision);loaded=f.save(loaded);
      assert(codes(loaded).some(([code])=>code===factory)); // Its VIN does not match the mistyped case VIN yet.
    }
    const history=structuredClone(loaded.policy_change.endorsement_changes);
    loaded.vehicles[0].vin=finalNewVin;loaded.policy_change.requested_changes[0].new_value={vin:finalNewVin};
    loaded.policy_change.requested_changes.push({id:"SYN_CORRECTION",type:"OTHER_POLICY_CHANGE",field:"vin",subject_id:"V-1",previous_value:vin2,new_value:finalNewVin});
    loaded=f.save(loaded);const before=structuredClone(loaded),warnings=evaluateIntakeWarnings(loaded,[]);
    assert.equal(warnings.some(w=>w.code===factory),!hasApplicableDecision,status+" / "+String(reference));
    assert(!warnings.some(w=>w.code===identity));
    assert.deepEqual(loaded.policy_change.endorsement_changes,history);assert.deepEqual(loaded.policy_change.endorsement_changes[0],oldDecision);
    if(hasApplicableDecision)assert.deepEqual(loaded.policy_change.endorsement_changes[1],currentDecision);
    assert.deepEqual(loaded.policy_change.transaction_types,["VEHICLE_SUBSTITUTION"]);
    assert.equal(loaded.vehicles[0].id,"V-1");assert.equal(loaded.vehicles[0].vin,finalNewVin);
    assert.deepEqual(loaded,before);assert.deepEqual(f.reload(),before);
  }
});

test("full saved policy-level formal target sequence needs current VIN confirmation and never replaces coverage",t=>{
  const item=financialChange();item.coverage.endorsements=["OPCF 43"];
  item.vehicles.push(vehicle("V-2","SYNTHETICVIN00004","Used"));
  const f=persistedAdvisoryFixture(t,item);
  f.repo.saveIntakeOpcf43Target(item.case_id,{vehicleKey:"V-1",verified:true});let loaded=f.reload();
  assert.equal(loaded.intake_opcf43_vehicle_target.vehicle_vin,vin1);
  loaded.vehicles[0].vin=vin2;loaded.vehicles[0].purchase_condition="New";
  loaded.policy_change.transaction_types=["VEHICLE_SUBSTITUTION"];loaded.policy_change.requested_action="Replace vehicle";
  loaded.policy_change.requested_changes=[{type:"VEHICLE_SUBSTITUTION",subject_id:"V-1",previous_value:vin1,new_value:vin2}];
  loaded=f.save(loaded);assert.equal(loaded.intake_opcf43_vehicle_target,undefined);assert(codes(loaded).some(([code])=>code===factory));
  f.repo.saveIntakeOpcf43Target(item.case_id,{vehicleKey:"V-1",verified:true});loaded=f.reload();
  assert(!codes(loaded).some(([code])=>code===factory));
  loaded.vehicles[0].vin=finalNewVin;loaded.policy_change.requested_changes[0].new_value=finalNewVin;
  loaded=f.save(loaded);assert.equal(loaded.intake_opcf43_vehicle_target,undefined);assert(codes(loaded).some(([code])=>code===factory));
  assert.deepEqual(loaded.coverage.endorsements,["OPCF 43"]);assert.deepEqual(loaded.policy_change.endorsement_changes,[]);
  f.repo.saveIntakeOpcf43Target(item.case_id,{vehicleKey:"V-1",verified:true});loaded=f.reload();
  assert.equal(loaded.intake_opcf43_vehicle_target.vehicle_vin,finalNewVin);assert(!codes(loaded).some(([code])=>code===factory));
  assert.deepEqual(loaded.coverage.endorsements,["OPCF 43"]);assert.deepEqual(loaded.policy_change.endorsement_changes,[]);
});

test("a previous_status explicitly replaced by new_status is history, not a second active contrary decision",t=>{
  const f=persistedAdvisoryFixture(t,replacement());
  for(const [previous_status,new_status] of [["DECLINED","ADDED"],["NOT_ELIGIBLE","ADDED"],["REMOVED","ADDED"],["ADDED","DECLINED"]]){
    const item=f.repo.getCase(f.initial.case_id);const transition={endorsement:"OPCF 43",action:"ADD",vehicle:vin2,previous_status,new_status};
    item.policy_change.endorsement_changes=[transition];const loaded=f.save(item),before=structuredClone(loaded);
    assert.deepEqual(codes(loaded),[]);assert.deepEqual(loaded.policy_change.endorsement_changes,[transition]);assert.deepEqual(loaded,before);
  }
});
