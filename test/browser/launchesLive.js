/**
 * Drives the Launches desk's Live card in a real browser (Playwright's
 * Chromium) with the live feed as a stand-in: the three columns, a launch
 * arriving 10 seconds later and marked new, the network switch, "Alert me at
 * graduation" on a curve (Graduation Watch), and phone width.
 * The page's other cards (the sniper, the AI picks, the top wallets) read the
 * database, so it needs one; their prices are a stand-in:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/launchesLive.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
// One user's page makes more reads a minute here than a person would (each step reloads it, the clock runs fast): the
// limit per address is raised, as for the predictions page's script.
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', API_RATE_LIMIT_PER_MINUTE: '600' });
const addr = n => '0x' + n.toString(16).padStart(40, '0');
const ago = s => new Date(Date.now() - s * 1000).toISOString();

const launches = require('../../src/services/launches');
launches.feed = async ({ chain }) => ({ chain, chain_name: chain, tokens: [], sources: ['stand-in'], note: '' });
launches.curves = async ({ chain }) => ({ chain, launchpad: 'x', tokens: [], source: 'stand-in', note: '' });

// Graduation Watch reads a coin's curve before it's added to the list: the stand-in Virtuals curve.
const lps = require('../../src/services/launchpads');
const standInCurve = token => (token === addr(0x507) ? { launchpad: 'virtuals', name: 'Virtuals', ticker: 'CURVE', state: 'curve', curve: { progress_pct: 91.5 }, source: 'stand-in' } : null);
lps.identify = async (_chain, token) => standInCurve(token) || { launchpad: null };
lps.virtualsV5Curve = async token => standInCurve(token);
lps.virtualsCurve = async () => null;

let reads = 0;
const items = [
  { chain: 'base', launchpad: 'clanker', launchpad_name: 'Clanker', token: addr(0x501), symbol: 'CLK', name: 'Clank', creator: addr(0xa2), at: ago(40), flags: { flags: [{ level: 'warn', text: 'More can be minted', source: 'GoPlus' }] } },
  { chain: 'base', launchpad: 'zora', launchpad_name: 'Zora', token: addr(0x502), symbol: 'ZED', name: 'Zed', creator: addr(0xb1), at: ago(90), flags: { flags: [{ level: 'ok', text: 'None of GoPlus\'s red flags', source: 'GoPlus' }] } },
];
const SOLMINT = '9irvvAqqWs2kaN6xzgiknSwJQt21x9FYuH5sZceUpump';
require('../../src/services/liveLaunches').live = async ({ chain }) => {
  reads++;
  if (chain === 'solana') {
    return {
      chain, chain_name: 'Solana', read_at: new Date().toISOString(), refresh_seconds: 20,
      columns: {
        new: { items: [{ chain, launchpad: 'pumpfun', launchpad_name: 'pump.fun', token: SOLMINT, symbol: 'PUMPY', name: 'Pumpy', at: ago(12), flags: { flags: [{ level: 'ok', text: 'No mint or freeze authority left', source: 'Solana RPC (the mint)' }] } }], source: 'stand-in pools' },
        graduating: { items: [{ token: SOLMINT, symbol: 'PUMPY', launchpad: 'pumpfun', launchpad_name: 'pump.fun', progress_pct: 89.4, in_curve: 58.5, symbol_in_curve: 'SOL', tradable: true }], source: 'stand-in curves' },
        graduated: { items: [], hours_covered: 1, source: 'stand-in graduations' },
      },
      note: 'Not financial advice.',
    };
  }
  const fresh = reads > 1 && chain === 'base' ? [{ chain, launchpad: 'virtuals', launchpad_name: 'Virtuals', token: addr(0x503), symbol: 'NEWB', name: 'Brand new', creator: null, at: ago(3) }] : [];
  return {
    chain, chain_name: chain === 'bsc' ? 'BNB Chain' : 'Base', read_at: new Date().toISOString(), refresh_seconds: 10,
    columns: {
      new: { items: chain === 'bsc' ? [{ chain, launchpad: 'fourmeme', launchpad_name: 'four.meme', token: addr(0x601), symbol: 'FOUR', name: 'Four', creator: addr(0xc0), at: ago(5) }] : [...fresh, ...items], source: 'stand-in launch events' },
      graduating: { items: [{ token: addr(0x507), symbol: 'CURVE', launchpad: 'virtuals', launchpad_name: 'Virtuals', progress_pct: 91.5, tradable: true }, { token: addr(0x508), symbol: 'OTHERQ', launchpad: 'fourmeme', launchpad_name: 'four.meme', progress_pct: 80, tradable: false }], source: 'stand-in purchases' },
      graduated: { items: [{ token: addr(0x505), symbol: 'GRAD', launchpad: 'virtuals', launchpad_name: 'Virtuals', agent_token: addr(0x506), at: ago(3600) }], hours_covered: 24, source: 'stand-in graduations' },
    },
    note: 'Not financial advice.',
  };
};

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  // The sniper's and the top wallets' dollar figures: a stand-in SOL price, so nothing reaches DefiLlama.
  require('../../src/providers/prices').usdPrice = async () => 150;
  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/status of (400|401|402)/.test(m.text())) errors.push(m.text()); });
  await page.clock.install();
  try {
    await page.goto(`${url}/launches`);
    await page.locator('#v-new li.live-item').first().waitFor();
    assert.deepEqual(await page.$$eval('#v-new .live-top strong', s => s.map(x => x.textContent)), ['CLK', 'ZED']);
    assert.equal(await page.locator('#v-new li.fresh').count(), 0, 'nothing is marked new on the first read');
    assert.match(await page.textContent('#v-new li:first-child'), /Launched \d+ s ago by 0x0000…00a2.*More can be minted/s);
    assert.equal(await page.getAttribute('#v-new li:first-child a.primary', 'href'), `/trade?chain=base&token=${addr(0x501)}&side=buy#trade-card`);
    assert.equal(await page.getAttribute('#v-new li:first-child a:not(.primary)', 'href'), `/token?chain=base&token=${addr(0x501)}`);
    console.log('✔ new launches: newest first, with who launched them, their flags, a checked buy and the token page');

    assert.equal(await page.getAttribute('#v-near li:first-child [role=progressbar]', 'aria-valuenow'), '91.5');
    assert.match(await page.textContent('#v-near li:nth-child(2)'), /Priced in another token/);
    assert.equal(await page.locator('#v-near li:nth-child(2) a.primary').count(), 0, 'no buy button for a curve RektBull doesn\'t trade');
    assert.match(await page.textContent('#v-grad li'), /Graduated 1 h ago; it now trades as 0x0000/);
    assert.equal(await page.getAttribute('#v-grad li a.primary', 'href'), `/trade?chain=base&token=${addr(0x506)}&side=buy#trade-card`, 'a graduated Virtuals token is bought as its new token');
    console.log('✔ nearest to graduating with its progress; just graduated with the token it became');

    await page.clock.runFor(10500);
    await page.locator('#v-new li.fresh').waitFor();
    assert.deepEqual(await page.$$eval('#v-new .live-top strong', s => s.map(x => x.textContent)), ['NEWB', 'CLK', 'ZED']);
    assert.equal(await page.locator('#v-new li.fresh').count(), 1, 'only the one that just arrived is marked');
    assert.match(await page.textContent('#v-status'), /Updated .* · 1 new/);
    console.log('✔ 10 seconds later, a new launch appears by itself, marked new');

    // Graduation Watch: signed out, the button asks to sign in; signed in, it adds the coin and switches the agent on.
    const { rows: [acct] } = await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'ab'.repeat(20)}') RETURNING id, wallet`);
    await page.evaluate(([t, a]) => { sessionStorage.setItem('rb_token', t); sessionStorage.setItem('rb_wallet', a); }, [require('../../src/auth/siwe').issueToken(acct), acct.wallet]);
    await page.reload();
    await page.locator('#v-near li:first-child button', { hasText: 'Alert me at graduation' }).click();
    await page.locator('#v-near li:first-child .grad-on').waitFor();
    assert.match(await page.textContent('#v-msg'), /Graduation Watch is on for CURVE and the curve coins you hold: an alert at 90% sold, and when each graduates/);
    const { rows: [gs] } = await db.query(`SELECT enabled, settings FROM agent_settings WHERE account_id = $1 AND agent = 'graduation_watch'`, [acct.id]);
    assert.deepEqual([gs.enabled, gs.settings.tokens.map(t => [t.chain, t.token, t.label])], [true, [['base', addr(0x507), 'CURVE']]]);
    await page.reload();
    await page.locator('#v-near li:first-child .grad-on').waitFor();
    assert.equal(await page.locator('#v-near li:nth-child(2) button', { hasText: 'Alert me at graduation' }).count(), 1, 'the other curve still offers it');
    // Switched off on the agents page: the coin stays listed, and its card offers the button again.
    await db.query(`UPDATE agent_settings SET enabled = false WHERE account_id = $1 AND agent = 'graduation_watch'`, [acct.id]);
    await page.reload();
    await page.locator('#v-near li:first-child button', { hasText: 'Alert me at graduation' }).waitFor();
    console.log('✔ "Alert me at graduation": the coin added to Graduation Watch, shown as on after a reload');

    // New Graduations: one tap above "Just graduated" switches the agent on; shown as on after a reload.
    await page.locator('#v-newgrad button', { hasText: 'Tell me about new graduations' }).click();
    await page.locator('#v-newgrad a', { hasText: 'Change it' }).waitFor();
    assert.match(await page.textContent('#v-msg'), /New Graduations is on: an alert when a coin graduates and passes RektBull's checks, at most 10 a day/);
    const { rows: [ng] } = await db.query(`SELECT enabled FROM agent_settings WHERE account_id = $1 AND agent = 'new_graduations'`, [acct.id]);
    assert.equal(ng.enabled, true);
    await page.reload();
    await page.locator('#v-newgrad a', { hasText: 'Change it' }).waitFor();
    console.log('✔ "Tell me about new graduations": New Graduations switched on with one tap');

    // A read still on its way when the session ends (here a 401; connecting another wallet is the same) is dropped: the
    // card doesn't show the earlier session's coins as on.
    await db.query(`UPDATE agent_settings SET enabled = true WHERE account_id = $1 AND agent = 'graduation_watch'`, [acct.id]);
    let hold;
    const heldRead = new Promise(r => { hold = r; });
    await page.route('**/v1/graduation-watch', route => hold(route));
    await page.reload();
    const held = await heldRead;
    await page.route('**/v1/my-agents', route => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthorized"}' }));
    await page.evaluate(() => window.RB.api('GET', '/v1/my-agents').catch(() => null));
    assert.equal(await page.evaluate(() => window.RB.signedIn()), false, 'the 401 ended the session');
    await page.unroute('**/v1/my-agents');
    const answered = page.waitForResponse('**/v1/graduation-watch');
    await held.continue();
    await answered;
    await page.clock.runFor(10500);
    await page.locator('#v-near li:first-child button', { hasText: 'Alert me at graduation' }).waitFor();
    assert.equal(await page.locator('#v-near .grad-on').count(), 0, 'nothing shown as on for the session that ended');
    await page.unroute('**/v1/graduation-watch');
    console.log('✔ a read answered after the session ended isn\'t shown');

    await page.selectOption('#v-chain', 'bsc');
    await page.locator('#v-new .live-top strong', { hasText: 'FOUR' }).waitFor();
    assert.equal(await page.locator('#v-new li.fresh').count(), 0, 'switching network isn\'t "new"');
    console.log('✔ BNB Chain: four.meme\'s launches');

    await page.selectOption('#v-chain', 'solana');
    await page.locator('#v-new .live-top strong', { hasText: 'PUMPY' }).waitFor();
    assert.match(await page.textContent('#v-new li:first-child'), /pump\.fun.*No mint or freeze authority left/s);
    assert.equal(await page.getAttribute('#v-new li:first-child a.primary', 'href'), `/trade?chain=solana&token=${SOLMINT}&side=buy#trade-card`, 'a Solana buy on the Trade desk');
    assert.equal(await page.getAttribute('#v-new li:first-child a:not(.primary)', 'href'), `/safety?chain=solana&token=${SOLMINT}#check-card`, 'a Solana token is looked at on the Safety desk');
    assert.match(await page.textContent('#v-near li:first-child'), /89\.4%.*58\.5 SOL in the curve/s);
    if (process.env.SCREENSHOT_SOLANA) await page.locator('#live-card').screenshot({ path: process.env.SCREENSHOT_SOLANA });
    console.log('✔ Solana: pump.fun\'s new coins with what the mint says, curves with SOL raised, links to Solana trades and checks');

    if (process.env.SCREENSHOT_DESKTOP) { await page.selectOption('#v-chain', 'base'); await page.locator('#v-new .live-top strong', { hasText: 'CLK' }).waitFor(); await page.locator('#live-card').screenshot({ path: process.env.SCREENSHOT_DESKTOP }); }
    await page.setViewportSize({ width: 375, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'no sideways scroll at phone width');
    await page.screenshot({ path: process.env.SCREENSHOT || '/tmp/rektbull-launches-live.png', fullPage: false });
    console.log('✔ phone width: the columns stack, no sideways scroll');

    assert.deepEqual(errors, [], 'no page errors');
    console.log('all passed');
  } catch (err) {
    console.error('FAILED:', err.message, errors);
    await page.screenshot({ path: '/tmp/rektbull-launches-failed.png', fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
})();
