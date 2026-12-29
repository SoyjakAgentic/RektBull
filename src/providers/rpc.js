/**
 * JSON-RPC with fallback: each configured endpoint in turn, then the
 * public one. A node error (the call itself is wrong) is not retried
 * elsewhere; a network error, a rate limit or a 5xx is. Event logs
 * (evmLogs) go to endpoints that answer them, and a node's refusal of a
 * log query for its size or rate ("limit exceeded") is tried elsewhere too.
 */
const axios = require('axios');
const { rpcUrls, logsRpcUrls, topicLogsRpcUrls } = require('./chains');
const { track } = require('./usage');

class RpcError extends Error {}

const providerName = url => {
  try { return `rpc:${new URL(url).hostname}`; } catch { return 'rpc'; }
};

// A node refusing a log query for its size or its rate: another endpoint may answer it.
const REFUSED_FOR_SIZE = /limit|exceed|too many|range|rate/i;

// anyEndpoint: a node's error is tried on the next endpoint too (a method some nodes don't serve, like debug_traceTransaction).
async function call(chain, method, params, { timeout = 12000, urls = rpcUrls(chain), retryRefusals = false, anyEndpoint = false } = {}) {
  if (!urls.length) throw new RpcError(`no RPC endpoint for ${chain}`);
  let lastErr;
  let transient = false; // a network error, a timeout, a rate limit or a 5xx: worth asking again shortly
  const errors = []; // each endpoint's answer, in order: { fromNode, code, message } (third review, RR3-A3)
  for (const url of urls) {
    try {
      const data = await track(providerName(url), async () => {
        const { data } = await axios.post(url, { jsonrpc: '2.0', id: 1, method, params }, { timeout });
        return data;
      });
      if (data?.error) {
        // Keep the revert data, so callers can decode a contract's custom error.
        const revert = typeof data.error.data === 'string' ? data.error.data : data.error.data?.data;
        throw Object.assign(new RpcError(data.error.message || `${method} failed`), { fromNode: true, code: data.error.code, data: revert || undefined });
      }
      return data.result;
    } catch (err) {
      if (err.fromNode && !anyEndpoint && !(retryRefusals && REFUSED_FOR_SIZE.test(err.message))) throw err;
      lastErr = err;
      errors.push({ fromNode: !!err.fromNode, code: err.code, message: err.message });
      const status = err.response?.status;
      // A node's own answer (an error it returned) isn't a passing failure; no answer, a rate limit or a 5xx is.
      if (!err.fromNode && !err.isProviderLimit && (!status || status === 429 || status >= 500)) transient = true;
    }
  }
  throw Object.assign(new RpcError(`${method} on ${chain}: every endpoint failed (${lastErr?.message || 'unknown error'})`), { transient, errors });
}

/**
 * Did the contract itself refuse the call (a revert, or code that can't run it)? Only that is an answer about the
 * contract: any other error a node returns (a rate limit, an internal error, a busy node) says nothing about it.
 */
const REVERTED = /revert|invalid opcode|invalid jump/i;
const isRevert = err => !!err?.fromNode && (err.code === 3 || REVERTED.test(String(err.message || '')));

const evmRpc = (chain, method, params, opts) => call(chain, method, params, opts);
/** eth_getLogs for a filter, from endpoints that answer log queries. */
const evmLogs = (chain, filter, opts = {}) => call(chain, 'eth_getLogs', [filter], { ...opts, urls: logsRpcUrls(chain), retryRefusals: true });
// Logs filtered by topics alone (no contract address): only some keyless endpoints answer them.
const evmTopicLogs = (chain, filter, opts = {}) => call(chain, 'eth_getLogs', [filter], { ...opts, urls: topicLogsRpcUrls(chain), retryRefusals: true });
const solanaRpc = (method, params, opts) => call('solana', method, params, opts);

module.exports = { evmRpc, evmLogs, evmTopicLogs, solanaRpc, RpcError, isRevert };
