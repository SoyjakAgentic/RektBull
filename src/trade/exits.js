/**
 * The exit watcher for positions bought automatically, ported from
 * soyjak-agentic's positionWatcher.js (§637): each position is valued at the
 * router's reference price, and sold in full when it is down by the user's
 * stop-loss or up by their take-profit. These are the user's own numbers,
 * checked the same way every time; no model is involved.
 *
 * The sale is an autonomous trade like any other. While the grant lasts,
 * selling what the router bought isn't counted against the user's per-trade
 * and period limits onchain, so those don't block an exit; once the grant has
 * ended nothing trades, exits included, until the user sets new limits. The
 * wallet's own caps can still hold a sale back (the ERC-20 approval to the
 * router, or the day's Coinbase spend permission: second Opus audit, TS2-4),
 * so an exit sells what the wallet allows now, and the rest at a later check;
 * when an approval is what's short, the user is told. A position has at most
 * one exit in flight; a failed exit is retried after RETRY_MINUTES. Nothing
 * runs for a user who turned auto exits off, or whose permission is no longer
 * active.
 */
const { ethers } = require('ethers');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const networks = require('./networks');
const venues = require('./venues');
const autonomous = require('./autonomous');
const { evmRpc } = require('../providers/rpc');

const RETRY_MINUTES = 15;
const ERC20 = new ethers.Interface(['function allowance(address owner, address spender) view returns (uint256)', 'function balanceOf(address owner) view returns (uint256)']);
const PERM = '(address account, address spender, address token, uint160 allowance, uint48 period, uint48 start, uint48 end, uint256 salt, bytes extraData)';
const SPM = new ethers.Interface([`function getCurrentPeriod(${PERM} spendPermission) view returns ((uint48 start, uint48 end, uint160 spend))`]);

async function read(net, to, iface, fn, args) {
  const raw = await evmRpc(net.name, 'eth_call', [{ to, data: iface.encodeFunctionData(fn, args) }, 'latest']);
  return iface.decodeFunctionResult(fn, raw)[0];
}

/**
 * How much of `amount` the trading wallet lets the router take for a sale right now (TS2-4): no more than it holds,
 * and no more than its own cap on the router: the ERC-20 allowance (a MetaMask account or a Safe), or what is left of
 * this period of the token's Coinbase spend permission (which refills each period). `capped` says which cap is
 * short: 'approval' (only the user's new approval adds room) or 'period' (the next period does). A read that fails
 * leaves the amount as it is: the trade's own simulation refuses what the wallet won't allow.
 */
async function sellableNow(net, perm, token, amount) {
  amount = BigInt(amount);
  const wallet = perm.wallet;
  let room = amount;
  let capped = null;
  try {
    const held = BigInt(await read(net, token, ERC20, 'balanceOf', [wallet]));
    if (held < room) room = held;
  } catch { /* the simulation decides */ }
  try {
    if (perm.wallet_type === 'coinbase') {
      const sp = (perm.delegation?.spend_permissions || []).find(x => String(x.token).toLowerCase() === String(token).toLowerCase());
      if (!sp) return { amount: 0n, capped: 'approval' };
      const tuple = [sp.account, sp.spender, sp.token, BigInt(sp.allowance), Number(sp.period), Number(sp.start), Number(sp.end), BigInt(sp.salt), sp.extraData || '0x'];
      const period = await read(net, net.spendPermissionManager, SPM, 'getCurrentPeriod', [tuple]);
      const left = BigInt(sp.allowance) > BigInt(period.spend) ? BigInt(sp.allowance) - BigInt(period.spend) : 0n;
      if (left < room) { room = left; capped = 'period'; }
    } else {
      const allowed = BigInt(await read(net, token, ERC20, 'allowance', [wallet, net.router]));
      if (allowed < room) { room = allowed; capped = 'approval'; }
    }
  } catch { /* the simulation decides */ }
  return { amount: room, capped };
}

/** Tells the user an exit can't sell all of a position until their wallet allows more (once a day per position). */
async function alertShort(p, net, perm, room) {
  const myAgents = require('../services/myAgents');
  if (!(await myAgents.isOn(Number(p.account_id), 'trading_agent'))) return 0;
  const short = `${p.token.slice(0, 6)}…${p.token.slice(-4)}`;
  const text = room > 0n
    ? `Your wallet's approval to the Trade Router covers only part of this position, so RektBull is selling that part now. Approve more on the Trade desk ("Allow the router") for the rest to be sold.`
    : `Your wallet's approval to the Trade Router has no room left for this sale, so the exit can't go through. Approve more on the Trade desk ("Allow the router"), or sell it yourself.`;
  return myAgents.raise(Number(p.account_id), [{
    kind: 'trade_exit', severity: 'high', wallet: perm.wallet, dedupe: `exit-short:${net.chainId}:${p.token}:${new Date().toISOString().slice(0, 10)}`,
    title: `An exit of ${short} on ${net.name} is waiting for your wallet's approval`,
    detail: { reasons: [{ text, source: 'Trade desk; the token\'s allowance to the Trade Router, read onchain' }], token: p.token, chain: net.name },
  }]);
}

/** Why to exit now, or null: the user's stop-loss, then their take-profit. */
function exitReason({ valueUsd, costUsd, stopLossPct, takeProfitPct }) {
  if (!(costUsd > 0)) return null;
  const pnl = (valueUsd - costUsd) / costUsd * 100;
  if (pnl <= -stopLossPct) return `Stop-loss: down ${Math.abs(pnl).toFixed(1)}%, past your ${stopLossPct}% limit.`;
  if (pnl >= takeProfitPct) return `Take-profit: up ${pnl.toFixed(1)}%, past your ${takeProfitPct}% target.`;
  return null;
}

/** Tells the user an exit is under way (the Trading Agent's alert), unless they switched its alerts off. */
async function alertExit(p, net, intent, reason) {
  const myAgents = require('../services/myAgents');
  if (!(await myAgents.isOn(Number(p.account_id), 'trading_agent'))) return 0;
  const short = `${p.token.slice(0, 6)}…${p.token.slice(-4)}`;
  return myAgents.raise(Number(p.account_id), [{
    kind: 'trade_exit', severity: 'medium', wallet: p.wallet, dedupe: `exit:${intent.id}`,
    title: `Selling ${short} on ${net.name}: ${reason.split(':')[0].toLowerCase()}`,
    detail: { reasons: [{ text: `${reason} The sale goes back to your wallet, within the limits your wallet signed.`, source: 'Trade desk; value from the Trade Router\'s price view onchain' }], intent: intent.id, token: p.token, chain: net.name },
  }]);
}

async function tick() {
  if (!env.tradingEnabled) return;
  if (await require('../admin/stops').isStopped('auto_trading')) return; // the emergency stop (admin panel)
  for (const chainId of networks.chainIds()) {
    const net = networks.network(chainId);
    const { rows } = await db.query(
      `SELECT p.*, a.wallet,
              COALESCE(s.stop_loss_pct, 20) AS stop_loss_pct, COALESCE(s.take_profit_pct, 50) AS take_profit_pct, COALESCE(s.auto_exit, true) AS auto_exit
         FROM positions p JOIN accounts a ON a.id = p.account_id
         LEFT JOIN trade_settings s ON s.account_id = p.account_id
        WHERE p.chain = $1 AND p.amount_raw > 0 AND p.exit_intent_id IS NULL`,
      [net.name],
    );
    for (const p of rows) {
      try {
        if (!p.auto_exit) continue;
        const { rows: recent } = await db.query(
          `SELECT 1 FROM trade_intents WHERE account_id = $1 AND chain_id = $2 AND token = $3 AND source = 'exit' AND status = 'failed'
             AND finished_at > now() - make_interval(mins => $4) LIMIT 1`,
          [p.account_id, chainId, p.token, RETRY_MINUTES],
        );
        if (recent.length) continue;
        const valueUsd = Number(await venues.view(net, 'valueUsd', [p.token, BigInt(p.amount_raw)])) / 1e8;
        const reason = exitReason({ valueUsd, costUsd: Number(p.cost_usd), stopLossPct: Number(p.stop_loss_pct), takeProfitPct: Number(p.take_profit_pct) });
        if (!reason) continue;
        // What the wallet lets the router sell now; the rest at a later check (TS2-4).
        const { rows: [perm] } = await db.query(
          `SELECT * FROM trade_permissions WHERE account_id = $1 AND chain_id = $2 AND status = 'active' AND expires_at > now() ORDER BY created_at DESC LIMIT 1`,
          [p.account_id, chainId],
        );
        if (!perm) continue; // the position is left to the user
        const room = await sellableNow(net, perm, p.token, p.amount_raw);
        if (room.capped === 'approval') await alertShort(p, net, perm, room.amount).catch(err => logger.warn('exit alert not raised', { error: err.message }));
        if (room.amount <= 0n) {
          logger.info('exit waiting for the wallet to allow the sale', { account: p.account_id, token: p.token, capped: room.capped });
          continue;
        }
        const intent = await autonomous.queue({ id: Number(p.account_id), wallet: p.wallet }, { chain_id: chainId, side: 'sell', token: p.token, base: net.defaultBase, sell_amount: room.amount.toString() }, { source: 'exit', permissionId: perm.id, reason: room.amount < BigInt(p.amount_raw) ? `${reason} Selling what your wallet allows now; the rest at a later check.` : reason });
        await db.query('UPDATE positions SET exit_intent_id = $4 WHERE account_id = $1 AND chain = $2 AND token = $3', [p.account_id, net.name, p.token, intent.id]);
        logger.info('exit queued', { account: p.account_id, token: p.token, reason });
        await alertExit(p, net, intent, reason).catch(err => logger.warn('exit alert not raised', { error: err.message }));
      } catch (err) {
        // e.g. no active permission any more: the position is left to the user.
        logger.warn('exit not queued', { account: p.account_id, token: p.token, error: err.message });
      }
    }
  }
}

module.exports = { tick, exitReason, alertExit, sellableNow };
