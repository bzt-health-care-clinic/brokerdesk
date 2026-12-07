import {readFileSync,readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const expected=JSON.parse(readFileSync('tests/step5b-files.json'));
const actual=readdirSync('tests').filter(name=>/^step5b.*\.test\.mjs$/.test(name)).sort();
if(JSON.stringify(actual)!==JSON.stringify(expected))throw Error('Step 5B files differ from the reviewed source manifest. Review additions/removals explicitly.');
const result=spawnSync(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning','--test',...expected.map(name=>'tests/'+name)],{stdio:'inherit',windowsHide:true});
if(result.error)throw result.error;
process.exit(result.status??1);
