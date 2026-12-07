"use client";
import {useState} from 'react';import type{UploadedDocumentRecord}from'@/lib/extraction-types';import{signingRecordReminder}from'@/lib/signing-record-reminder';
function FileReminder({record}:{record:UploadedDocumentRecord}){
 const [expected,setExpected]=useState(''),[confirmed,setConfirmed]=useState(false),result=signingRecordReminder(record);
 return <div style={{padding:12,border:'1px solid #b45309',margin:'8px 0'}}><strong>{record.currentFileName??record.fileName}</strong>
 <p>{result.status==='OBSERVED'?`观察到 ${result.count} 条独立签署记录（物理页 ${result.pages.join(', ')||'未定位'}），仅计数，不核对姓名或笔迹。`:'无法自动判断：扫描、缺失或不明确的记录请人工看原件；这不表示未签字。'}</p>
 <label>该文件应有几位签署人？<select aria-label={'Expected signers '+record.id} value={expected} onChange={e=>{setExpected(e.target.value);setConfirmed(false);}}><option value="">未知／尚未核对</option>{Array.from({length:16},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}</select></label>
 <label><input type="checkbox" aria-label={'Expected signers confirmed '+record.id} checked={confirmed} disabled={!expected} onChange={e=>setConfirmed(e.target.checked)}/>我已核对当前申请的应签人数（不根据联合姓名推断）。</label>
 <p>{confirmed&&expected&&result.status==='OBSERVED'?`${result.count} / ${expected}：${result.count===Number(expected)?'记录数相符，仍须 Broker 人工核对原件。':'记录数不符，请人工核对；软件不据此判定谁未签。'}`:'应签人数或记录未核实，保持人工复核。'}</p>
 <small>扫描件：打开原件逐格人工核对后，使用页面顶部现有的 Signed application verified 人工确认，并选择当前文件。此提醒不会确认签字或写入日期，也不会绕过日期或其他 STOP。{result.reason}</small></div>;
}
export function SigningRecordReminders({caseId,records}:{caseId:string;records:UploadedDocumentRecord[]}){return <section aria-label="Signing record reminders"><h3>签字提醒／扫描件人工核对</h3>{records.filter(r=>['AUTO_APPLICATION','HAB_APPLICATION'].includes(r.documentType)||r.logicalDocuments?.some(s=>['AUTO_APPLICATION','HAB_APPLICATION'].includes(s.documentType))).map(r=><FileReminder key={caseId+JSON.stringify(r)} record={r}/>)}<p>各文件分别核对，绝不把不同文件的签署人合并；有文字不等于真实完成日期。</p></section>;}
