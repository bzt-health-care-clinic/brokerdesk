// Explicit checkout preparation, kept outside assertion code.
import {spawnSync} from 'node:child_process';
for(const script of ['tests/helpers/generate-p0-v1.mjs','tests/helpers/generate-repro-fixtures.mjs','tests/helpers/generate-browser-fixtures.mjs']){
 const result=spawnSync(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning',script],{stdio:'inherit',windowsHide:true});
 if(result.error)throw result.error;
 if(result.status!==0)process.exit(result.status??1);
}
