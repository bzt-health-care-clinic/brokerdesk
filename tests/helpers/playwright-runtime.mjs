import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {existsSync} from 'node:fs';
export function playwrightRuntime(){
 const explicit=process.env.BROKERDESK_PLAYWRIGHT_MODULE;
 const local=resolve('.test-tools/node_modules/playwright/index.mjs');
 return explicit?import(pathToFileURL(resolve(explicit)).href):existsSync(local)?import(pathToFileURL(local).href):import('playwright');
}
