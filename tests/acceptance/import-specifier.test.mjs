import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { root } from './runtime.mjs';

// Exercise the standalone test guard, not the current daily launcher's configuration.
const providerGuardImportSpecifier = new URL('./provider-network-guard.mjs', import.meta.url).href;

assert.equal(new URL(providerGuardImportSpecifier).protocol, 'file:');
assert.equal(fileURLToPath(providerGuardImportSpecifier), resolve(root, 'tests/acceptance/provider-network-guard.mjs'));

// Exercise Node's Windows-compatible preload entry point in a disposable process.
execFileSync(process.execPath, ['--import', providerGuardImportSpecifier, '--input-type=module', '--eval', `
import assert from 'node:assert/strict';
assert.throws(() => fetch('https://example.invalid/'), /Acceptance blocked an external backend request/);
`], { cwd: root, windowsHide: true });
console.log('PASS: file URL module specifier resolves and network guard remains active');
