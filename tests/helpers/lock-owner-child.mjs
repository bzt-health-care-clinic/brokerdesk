import {DatabaseSync} from 'node:sqlite';
import {acquirePackageOperationLock,releasePackageOperationLock} from '../../local-server/package-operation-locks.mjs';
const db=new DatabaseSync(process.argv[2]),id=process.argv[3],lock=acquirePackageOperationLock(db,id,'IMPORT');
process.send({state:'held',identified:!!db.prepare('SELECT 1 FROM package_operation_lock_owners WHERE owner_token=?').get(lock.owner_token)});
process.on('message',message=>{if(message==='release')releasePackageOperationLock(db,id,lock.owner_token);if(message==='exit'||message==='release'){db.close();process.disconnect();}});
