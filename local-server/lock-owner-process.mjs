import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {realpathSync,existsSync,lstatSync} from 'node:fs';
import {join,parse} from 'node:path';
const hash=value=>createHash('sha256').update(value).digest('hex');
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const ticks=value=>typeof value==='string'&&/^\d{16,20}$/.test(value);
const ownContexts=new Map();
// Supported local read-only Windows APIs. No remote session, process kill,
// policy override, native add-on, or process enumeration.
const command=String.raw`
$ErrorActionPreference='Stop'
try {
 $targetId=[int]$env:BROKERDESK_LOCK_PID
 $drive=$env:BROKERDESK_LOCK_DRIVE
 if($targetId -le 0 -or $drive -notmatch '^[A-Z]:$'){throw 'Unsupported target'}
 $disk=Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DeviceID='$drive'" -Property DriveType,FileSystem,VolumeSerialNumber -OperationTimeoutSec 3
 if($disk.DriveType -ne 3 -or $disk.FileSystem -ne 'NTFS' -or -not $disk.VolumeSerialNumber){throw 'Unsupported topology'}
 $boot=(Get-CimInstance -ClassName Win32_OperatingSystem -Property LastBootUpTime -OperationTimeoutSec 3).LastBootUpTime
 $guid=(Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid).MachineGuid
 if(-not $guid -or -not $boot){throw 'Missing local identity'}
 function Digest([string]$value){$sha=[Security.Cryptography.SHA256]::Create();try{return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($value)))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}}
 $out=@{status='OBSERVED';machine=Digest($guid.ToLowerInvariant()+'|'+[Environment]::MachineName.ToUpperInvariant());boot=$boot.ToUniversalTime().Ticks.ToString();volume=Digest($drive+'|'+$disk.VolumeSerialNumber+'|'+$disk.FileSystem);process_status='UNKNOWN'}
 $proc=$null
 try {
  try {$proc=[Diagnostics.Process]::GetProcessById($targetId)}catch{
   $inner=$_.Exception
   while($inner.InnerException){$inner=$inner.InnerException}
   if($inner -is [ArgumentException]){$out.process_status='ABSENT'}else{throw}
  }
  if($proc){
   $null=$proc.Handle
   $out.process_start=$proc.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()
   $out.process_status=if($proc.WaitForExit(0)){'EXITED'}else{'LIVE'}
  }
 }finally{if($proc){$proc.Dispose()}}
 $out|ConvertTo-Json -Compress
}catch{@{status='UNAVAILABLE';process_status='UNKNOWN'}|ConvertTo-Json -Compress}
`;
// Recovery is deliberately limited to standard per-user private application or
// local Windows temp storage. Arbitrary configured/synchronised/shared locations
// are not established as safe merely because their volume reports NTFS.
export function isPrivateDatabaseLocation(file,roots){
 if(typeof file!=='string'||!/^[A-Za-z]:\\/.test(file))return false;
 return roots.some(root=>typeof root==='string'&&file.toUpperCase().startsWith(root.replace(/[\\/]+$/,'').toUpperCase()+'\\'));
}
function databaseLocation(db){
 try{const file=db.prepare('PRAGMA database_list').all().find(row=>row.name==='main')?.file;
  const absolute=realpathSync.native(file);if(!/^[A-Za-z]:\\/.test(absolute))return null;
  const local=process.env.LOCALAPPDATA;
  if(!local)return null;
  const roots=['Temp','BrokerDesk'].flatMap(leaf=>{try{const root=join(local,leaf);return lstatSync(root).isSymbolicLink()?[]:[realpathSync.native(root)];}catch{return[];}});
  if(!isPrivateDatabaseLocation(absolute,roots))return null;
  return {drive:parse(absolute).root.slice(0,2).toUpperCase(),database:hash(absolute.toUpperCase())};
 }catch{return null;}
}
function observe(location,pid){
 if(process.platform!=='win32'||!location||!Number.isSafeInteger(pid)||pid<=0)return null;
 const exe=join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 if(!existsSync(exe))return null;
 try{return JSON.parse(execFileSync(exe,['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:8000,maxBuffer:65536,encoding:'utf8',env:{...process.env,BROKERDESK_LOCK_PID:String(pid),BROKERDESK_LOCK_DRIVE:location.drive}}).trim());}catch{return null;}
}
export function validLockOwner(identity){return identity?.version===1&&hex(identity.machine)&&ticks(identity.boot)&&hex(identity.volume)&&hex(identity.database)&&Number.isSafeInteger(identity.pid)&&identity.pid>0&&ticks(identity.process_start);}
export function captureCurrentLockOwner(db){
 const location=databaseLocation(db);if(!location)return null;
 let observed=ownContexts.get(location.drive);
 if(!observed){observed=observe(location,process.pid);if(observed?.status==='OBSERVED'&&observed.process_status==='LIVE')ownContexts.set(location.drive,observed);}
 const identity={version:1,machine:observed?.machine,boot:observed?.boot,volume:observed?.volume,database:location.database,pid:process.pid,process_start:observed?.process_start};
 return observed?.status==='OBSERVED'&&observed.process_status==='LIVE'&&validLockOwner(identity)?identity:null;
}
// Also supports ordinary deterministic observation doubles in tests. Missing or
// mismatched platform/boot/topology proof never becomes positive exit evidence.
export function classifyLockOwner(identity,location,observed){
 if(!validLockOwner(identity)||!location||location.database!==identity.database)return {state:'UNKNOWN',reason:'IDENTITY_OR_TOPOLOGY_UNVERIFIED'};
 if(observed?.status!=='OBSERVED')return {state:'UNKNOWN',reason:'PROBE_UNAVAILABLE'};
 if(observed.machine!==identity.machine||observed.boot!==identity.boot||observed.volume!==identity.volume)return {state:'UNKNOWN',reason:'MACHINE_BOOT_OR_VOLUME_MISMATCH'};
 if(observed.process_status==='ABSENT')return {state:'TERMINATED',reason:'PROCESS_NOT_PRESENT'};
 if(!ticks(observed.process_start)||!['LIVE','EXITED'].includes(observed.process_status))return {state:'UNKNOWN',reason:'PROCESS_INSTANCE_UNVERIFIED'};
 if(observed.process_start!==identity.process_start)return {state:'TERMINATED',reason:'PID_HAS_DIFFERENT_INSTANCE'};
 return observed.process_status==='EXITED'?{state:'TERMINATED',reason:'PROCESS_EXIT_CONFIRMED'}:{state:'LIVE',reason:'EXACT_INSTANCE_ALIVE'};
}
export function probeLockOwner(db,identity){
 const location=databaseLocation(db);if(!validLockOwner(identity)||!location||location.database!==identity.database)return {state:'UNKNOWN',reason:'IDENTITY_OR_TOPOLOGY_UNVERIFIED'};
 return classifyLockOwner(identity,location,observe(location,identity.pid));
}
