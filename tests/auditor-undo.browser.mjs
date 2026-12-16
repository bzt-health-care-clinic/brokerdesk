import {createServer} from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Render the actual form against the disposable Auditor API. Only the HTML shell is supplied here.
export async function exerciseForm(origin, data, records, action) {
  const {chromium}=await import(pathToFileURL(process.env.BD_TEST_PLAYWRIGHT));
  const result=await build({
    stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {ChangeAuthorizationPanel} from './components/submission-panel';
      function CasePanel(){
        const [item,save]=useState(window.seed.data);
        return <ChangeAuthorizationPanel auditor data={item} records={window.seed.records} saveState="saved" onCaseSaved={save}/>;
      }
      createRoot(document.getElementById('root')).render(<CasePanel/>);`},
    bundle:true,write:false,jsx:'automatic',tsconfig:'tsconfig.json',
    define:{'process.env':'{}','process.env.NEXT_PUBLIC_BROKERDESK_LOCAL_API_URL':JSON.stringify(origin)}
  });
  const browser=await chromium.launch({channel:'chrome',headless:true});
  const server=createServer((req,res)=>{res.setHeader("Content-Type","text/html");res.end('<div id="root"></div>')});
  try{
    await new Promise((resolve,reject)=>server.once("error",reject).listen(5173,"127.0.0.1",resolve));
    const page=await browser.newPage(),errors=[],writes=[];
    page.setDefaultTimeout(6000);
    page.on('requestfailed',r=>errors.push(r.failure()?.errorText));
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(r.method()==='POST')writes.push(r.url())});
    const shell='http://127.0.0.1:5173/synthetic-undo';
    await page.goto(shell);
    await page.evaluate(seed=>{window.seed=seed},{data,records});
    await page.addScriptTag({content:result.outputFiles[0].text});
    const undo=page.getByRole('button',{name:'Undo Local Auditor confirmation'});
    const confirm=page.getByRole('button',{name:'Confirm current authorization as Local Auditor'});
    const verified=page.getByText(/^Verified:.*Local Auditor/);
    if(action==='readonly'){
      await verified.waitFor();assert.equal(await undo.count(),0);
      assert.deepEqual(writes,[]);
    }else{
      if(action==='undo'){
        await verified.waitFor();
        page.once('dialog',d=>d.dismiss());await undo.click();
        await undo.waitFor();assert.deepEqual(writes,[]);
        page.once('dialog',d=>d.accept());await undo.click();
        await confirm.waitFor();
      }else{
        await page.getByLabel('Signature page for '+data.insured.name).fill('1');
        await page.getByRole('checkbox',{name:/I visually verified/}).check();
        page.once('dialog',d=>d.accept());await confirm.click();
        await undo.waitFor();
      }
      assert.deepEqual(writes,[origin+'/cases/'+data.case_id+'/change-authorization']);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS headless Auditor form + real HTTP',action);
  }finally{await browser.close();server.close()}
}
