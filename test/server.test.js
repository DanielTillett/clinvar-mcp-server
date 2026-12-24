import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'test', version: '1' });
before(async () => {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', './fixtures/api.js', 'build/index.js'],
  }));
  const { tools } = await client.listTools();
  assert.ok(tools.some(tool => tool.name === 'clinvar_data'));
});
after(() => client.close());

async function call(method, args) {
  const result = await client.callTool({ name: 'clinvar_data', arguments: { method, ...args } });
  const text = result.content[0].text;
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

test('reads current VCV fields and excludes unrelated descriptions', async () => {
  const record = await call('get_variant_details', { id: '9' });
  assert.equal(record.variation_name, 'A & B');
  assert.deepEqual(record.gene_symbols, ['EXAMPLE']);
  assert.deepEqual(record.clinical_significances, []);
  await assert.rejects(call('get_variant_details', { id: '10' }), /No matching/);
  const summary = await call('get_variant_summary', { id: '9' });
  assert.equal(summary.variants[0].clinical_significance, 'example');
});

test('distinguishes no hits from NCBI application errors', async () => {
  assert.equal((await call('search_variants', { query: 'empty' })).count, 0);
  await assert.rejects(call('search_variants', { query: 'invalid' }), /rejected/);
  await assert.rejects(call('search_variants', { query: 'a', retmax: -1 }), /retmax/);
});

test('includes nested alleles and labels each reference assembly', async () => {
  const result = await call('get_variant_details', { id: '11' });
  assert.deepEqual(result.gene_symbols, ['SECOND']);
  assert.deepEqual(result.chromosomal_locations, ['GRCh38 chr1:100-100']);
});
