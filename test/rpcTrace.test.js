/**
 * Tracing a transaction (trade/txProof.js), which some RPC nodes serve and others refuse: every endpoint is asked in
 * turn, where an ordinary call stops at the first node's own error. Two local stand-in nodes; no network.
 */
const http = require('http');
const test = require('node:test');
const assert = require('node:assert/strict');

const node = handler => new Promise(resolve => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...handler(method, params) }));
    });
  });
  server.listen(0, '127.0.0.1', () => resolve(server));
});

test('a trace is asked of every endpoint in turn; an ordinary call stops at the first node\'s error', async t => {
  const asked = [];
  const refuses = await node(method => { asked.push(`a:${method}`); return { error: { code: -32601, message: `the method ${method} does not exist/is not available` } }; });
  const traces = await node((method, params) => {
    asked.push(`b:${method}`);
    return method === 'debug_traceTransaction' ? { result: { type: 'CALL', from: '0x' + '11'.repeat(20), to: '0x' + '22'.repeat(20), input: '0x', value: '0x0', calls: [] } } : { result: '0x1' };
  });
  t.after(() => { refuses.close(); traces.close(); });
  process.env.RPC_URLS_BASE = [refuses, traces].map(s => `http://127.0.0.1:${s.address().port}`).join(',');

  const proof = require('../src/trade/txProof');
  const tree = await proof.trace('base', '0x' + 'ab'.repeat(32));
  assert.equal(tree.from, '0x' + '11'.repeat(20), 'the second node traced it');
  assert.deepEqual(asked, ['a:debug_traceTransaction', 'b:debug_traceTransaction']);

  asked.length = 0;
  await assert.rejects(require('../src/providers/rpc').evmRpc('base', 'eth_chainId', []), /does not exist/);
  assert.deepEqual(asked, ['a:eth_chainId'], 'an ordinary call isn\'t asked again elsewhere after a node\'s own error');

  // No node traces (every endpoint refuses): no proof (null), never an error that would stop a trade confirming.
  const rpc = require('../src/providers/rpc');
  const real = rpc.evmRpc;
  rpc.evmRpc = async (chain, method) => { throw new Error(`${method} on ${chain}: every endpoint failed (the method does not exist)`); };
  t.after(() => { rpc.evmRpc = real; });
  assert.equal(await proof.trace('base', '0x' + 'cd'.repeat(32)), null);
});
