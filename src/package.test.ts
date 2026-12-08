import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as {
  version: string;
  bin: Record<string, string>;
  main: string;
  types: string;
  exports: Record<string, unknown>;
  dependencies: Record<string, string>;
};

test('exports map points the library entry at dist/lib', () => {
  const root = pkg.exports['.'] as { import: string; types: string };
  assert.equal(root.import, './dist/lib.js');
  assert.equal(root.types, './dist/lib.d.ts');
  assert.equal(pkg.main, './dist/lib.js');
  assert.equal(pkg.types, './dist/lib.d.ts');
  assert.equal(pkg.exports['./package.json'], './package.json');
  assert.equal((root as { default?: string }).default, './dist/lib.js');
});

test('exports keep stdio and 0.9.0 deep imports resolving', () => {
  assert.equal(pkg.exports['./stdio'], './dist/index.js');
  assert.equal(pkg.exports['./dist/*'], './dist/*');
});

test('the stdio binary stays dist/index.js', () => {
  assert.equal(pkg.bin['rarecloud-mcp'], 'dist/index.js');
});

test('the MCP SDK is pinned exactly', () => {
  assert.equal(pkg.dependencies['@modelcontextprotocol/sdk'], '1.29.0');
});

test('version is 0.11.0', () => {
  assert.equal(pkg.version, '0.11.0');
});
