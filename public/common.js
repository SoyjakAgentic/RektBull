/* RektBull pages: the wallet connection and sign-in every page shares.
 * The wallet signs everything; no page ever sees a key. Sign-in carries over
 * between pages in this tab (sessionStorage), and is never required to look. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);

  /* state.wallet/provider/address: the connected EVM wallet (what EVM pages send through).
   * state.sol: the connected Solana wallet { wallet, account, address }. state.signedAs: the
   * address the session signed in with, and state.kind its kind ('evm' or 'solana'). */
  const state = { wallets: [], wallet: null, provider: null, address: null, sol: null, token: null, signedAs: null, kind: null };
  try {
    state.token = sessionStorage.getItem('rb_token');
    state.signedAs = sessionStorage.getItem('rb_wallet');
    state.kind = sessionStorage.getItem('rb_kind') || (state.signedAs ? 'evm' : null);
    if (state.kind === 'evm') state.address = state.signedAs;
  } catch { /* storage blocked */ }
  const listeners = [];

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return e;
  }
  function say(id, text, kind) { const m = $(id); if (!m) return; m.textContent = text || ''; m.className = 'msg' + (kind ? ' ' + kind : ''); }
  const short = a => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '');
  const usd = cents => '$' + (cents / 100).toFixed(2);
  /** The message as 0x-hex UTF-8, the form personal_sign takes (no library needed). */
  const hexUtf8 = text => '0x' + Array.from(new TextEncoder().encode(text), b => b.toString(16).padStart(2, '0')).join('');

  function forget() {
    state.token = null;
    try { sessionStorage.removeItem('rb_token'); } catch { /* fine */ }
  }

  async function api(method, path, body) {
    const res = await fetch(path, {
      method, headers: { 'content-type': 'application/json', ...(state.token ? { authorization: 'Bearer ' + state.token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && state.token && !path.startsWith('/v1/auth/')) { forget(); render(); notify(); } // signed out: the listeners hear it
    if (!res.ok) throw Object.assign(new Error(data.message || data.error || res.statusText), { status: res.status, data });
    return data;
  }
  /**
   * Every EVM wallet request. The ones that sign (public/guard.js SIGNING) go through RektBull's signing guard first
   * (docs/SIGNING_GUARD.md): it refuses anything that names a contract, spender or recipient RektBull's pages don't
   * use, before the wallet shows it. Without the guard nothing is signed.
   */
  function guard() {
    if (!window.RBGuard) throw Object.assign(new Error('RektBull\'s signing guard didn\'t load, so nothing can be signed on this page. Reload it.'), { code: 'rb_guard' });
    return window.RBGuard;
  }
  /**
   * Runs the guard on a request without sending it, and returns the chain it checked it against: one read of the
   * wallet's chain, which the registry reads (`call`) and the request itself are then bound to.
   */
  const CHECK_DEADLINE_MS = 20000; // above the guard's own 10 seconds per registry read
  /*
   * When a signing's first guard check began, how long it took, and when the wallet was first asked: the Trade desk's
   * click-speed timing (trade.js go), read once the wallet has answered. Only times: nothing here changes what's signed.
   */
  const clock = { guardAt: null, guardMs: null, askedAt: null };
  const signClock = {
    reset: () => { clock.guardAt = clock.guardMs = clock.askedAt = null; },
    // The wallet refused the first ask as one it doesn't support (wallet_sendCalls): the real prompt is the next ask,
    // after the guard checks again, so both are timed again (the guard from its first start).
    again: () => { clock.guardMs = clock.askedAt = null; },
    read: () => ({ ...clock }),
  };
  const guardStarts = () => { if (clock.guardAt === null) clock.guardAt = performance.now(); };
  const guardPassed = () => { if (clock.guardMs === null && clock.guardAt !== null) clock.guardMs = Math.round(performance.now() - clock.guardAt); };
  const walletAsked = () => { if (clock.askedAt === null) clock.askedAt = performance.now(); };
  async function check(method, params = []) {
    guardStarts();
    const p = state.provider;
    // A network change while the guard reads (0x's registry, through the wallet) voids the check: the wallet's own event,
    // and, after a registry read, its chain read again, so the answers and the request are for the chain the guard checked.
    let moved = false;
    const onMove = () => { moved = true; };
    if (typeof p.on === 'function') p.on('chainChanged', onMove);
    // The whole check has a deadline: a wallet that never answers a read stops it (nothing signed), never holds the page.
    let timer;
    try {
      return await Promise.race([
        (async () => {
          const chainId = await p.request({ method: 'eth_chainId' });
          let read = false;
          await guard().evm(method, params, { address: state.address, chainId, call: (to, data) => { read = true; return p.request({ method: 'eth_call', params: [{ to, data }, 'latest'] }); } });
          // The chain is read again only when the guard read through the wallet (0x's registry): those answers depend on
          // it. Otherwise the request is bound to the chain read above (a transaction names it), and a second read would
          // only be one more wait on the wallet before a step goes out.
          const after = read ? await p.request({ method: 'eth_chainId' }) : chainId;
          if (moved || Number(after) !== Number(chainId) || p !== state.provider) {
            throw Object.assign(new Error('Your wallet changed network while RektBull was checking this. Nothing was signed; try again.'), { code: 'rb_chain_moved' });
          }
          guardPassed();
          return chainId;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('Your wallet didn\'t answer while RektBull was checking this. Nothing was signed; try again.'), { code: 'rb_check_timeout' })), CHECK_DEADLINE_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
      if (typeof p.removeListener === 'function') p.removeListener('chainChanged', onMove);
    }
  }
  async function request(method, params = []) {
    if (guard().SIGNING.has(method)) {
      const chainId = await check(method, params);
      // A transaction names the chain the guard checked, so the wallet refuses it if the network changed meanwhile.
      if (method === 'eth_sendTransaction' && params[0] && params[0].chainId === undefined) params = [{ ...params[0], chainId }, ...params.slice(1)];
      walletAsked();
    }
    return state.provider.request({ method, params });
  }
  /** Signs and sends a Solana transaction (its wire bytes, base64, as the server prepared it), after the guard checks it. */
  async function solSend(base64, { sol = state.sol } = {}) {
    const send = sol?.wallet?.features?.['solana:signAndSendTransaction'];
    if (!send) throw new Error('This wallet can\'t send Solana transactions from a web page. Try Phantom, Solflare or MetaMask.');
    const transaction = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
    guardStarts();
    await guard().solana(transaction, { address: sol.address });
    guardPassed(); walletAsked();
    const [out] = await send.signAndSendTransaction({ account: sol.account, chain: SOL_CHAIN, transaction, options: { preflightCommitment: 'confirmed' } });
    return base58(out.signature);
  }
  /** Whether the connected Solana wallet can sign a transaction without sending it (so a tip can go through Jito or Sender). */
  const solCanSign = ({ sol = state.sol } = {}) => !!sol?.wallet?.features?.['solana:signTransaction'];
  /**
   * Signs a Solana transaction without sending it, after the guard checks it, and returns it signed (base64): the
   * server checks it's the one it prepared, then sends it through the routes it tips (/v1/trading/proposals/:id/send).
   */
  async function solSign(base64, { sol = state.sol, tips = null } = {}) {
    const sign = sol?.wallet?.features?.['solana:signTransaction'];
    if (!sign) throw new Error('This wallet can\'t sign a Solana transaction without sending it.');
    const transaction = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
    // `tips`: the Trade desk's trade with your tip, as you saved it in this browser ({ lamports, route })
    guardStarts();
    await guard().solana(transaction, { address: sol.address, tips });
    guardPassed(); walletAsked();
    const [out] = await sign.signTransaction({ account: sol.account, chain: SOL_CHAIN, transaction });
    let bin = '';
    for (const b of out.signedTransaction) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  const connected = () => state.provider || state.sol;

  /* EVM wallets: EIP-6963, with window.ethereum as a fallback */
  window.addEventListener('eip6963:announceProvider', e => {
    const { info, provider } = e.detail || {};
    if (!info || state.wallets.some(w => w.info.uuid === info.uuid)) return;
    state.wallets.push({ kind: 'evm', info, provider });
    render();
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));

  /* Solana wallets: the Wallet Standard (Phantom, Solflare, MetaMask's Solana account, Backpack…).
   * Each wallet registers itself; RektBull uses only connect and signMessage here, and
   * signAndSendTransaction on the trade page. */
  const SOL_CHAIN = 'solana:mainnet';
  function addSolanaWallet(w) {
    const f = w && w.features;
    if (!f || !f['standard:connect'] || !f['solana:signMessage'] || !(w.chains || []).includes(SOL_CHAIN)) return;
    if (state.wallets.some(x => x.kind === 'solana' && (x.wallet === w || x.info.name === w.name + ' · Solana'))) return;
    state.wallets.push({ kind: 'solana', wallet: w, info: { uuid: 'solana:' + w.name, name: w.name + ' · Solana', icon: w.icon } });
    render();
  }
  const standardApi = Object.freeze({ register: (...ws) => { ws.forEach(addSolanaWallet); return () => {}; } });
  window.addEventListener('wallet-standard:register-wallet', e => { try { e.detail(standardApi); } catch { /* a broken wallet */ } });
  try { window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: standardApi })); } catch { /* fine */ }

  /* A phone or tablet: no wallet extensions, but wallet apps with their own browsers. */
  const isPhone = () => /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  /**
   * Links that open this page inside a wallet app's own browser, where connecting works: each in the format the
   * wallet's own documentation gives (docs/MOBILE.md, checked 28 November 2026). A link to an app that isn't
   * installed opens its download page. Nothing goes through RektBull or anyone else.
   */
  function walletApps(href = location.href.split('#')[0]) {
    const u = encodeURIComponent(href);
    const ref = encodeURIComponent(location.origin);
    return [
      { name: 'MetaMask', chains: 'EVM chains and Solana', href: `https://link.metamask.io/dapp/${href.replace(/^https?:\/\//, '')}` },
      { name: 'Phantom', chains: 'Solana and EVM chains', href: `https://phantom.com/ul/browse/${u}?ref=${ref}` },
      { name: 'Coinbase Wallet', chains: 'EVM chains', href: `https://go.cb-w.com/dapp?cb_url=${u}` },
      { name: 'Trust Wallet', chains: 'EVM chains', href: `https://link.trustwallet.com/open_url?coin_id=60&url=${u}` },
      { name: 'Solflare', chains: 'Solana', href: `https://solflare.com/ul/v1/browse/${u}?ref=${ref}` },
    ];
  }
  const NO_WALLET = 'No wallet found. Install MetaMask, Phantom, Solflare or Coinbase Wallet, or open this page in your wallet\'s browser.';
  const NO_WALLET_PHONE = 'No wallet in this browser. Tap Account (or Connect wallet) to open this page in your wallet app.';
  setTimeout(() => {
    if (!state.wallets.some(w => w.kind === 'evm') && window.ethereum) { state.wallets.push({ kind: 'evm', info: { uuid: 'injected', name: 'Browser wallet' }, provider: window.ethereum }); render(); }
    if (!state.wallets.length) say('connect-msg', isPhone() ? NO_WALLET_PHONE : NO_WALLET, 'bad');
  }, 400);

  function render() {
    const box = $('wallets');
    if (box) box.replaceChildren(...state.wallets.map(w => el('button', { onclick: () => connect(w) }, 'Connect ' + w.info.name)));
    const who = $('who');
    if (who) {
      const live = state.kind === 'solana' ? state.sol : state.wallet;
      who.textContent = state.token && state.signedAs ? `Signed in: ${short(state.signedAs)}`
        : live ? `${live === state.sol ? state.wallets.find(w => w.wallet === state.sol.wallet)?.info.name || 'Solana wallet' : state.wallet.info.name}: ${short(live === state.sol ? state.sol.address : state.address)}`
          : 'Not signed in';
    }
    const btn = $('signin');
    if (btn) { btn.disabled = !connected(); btn.hidden = !!state.token; }
    const head = $('hdr-connect');
    if (head) head.textContent = state.token ? 'Account' : connected() ? 'Sign in' : 'Connect wallet';
  }

  /* A short message at the bottom of the screen, for pages without a message line of their own. */
  let toastTimer;
  function toast(text) {
    const t = $('toast');
    if (!t) return;
    t.textContent = text; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
  }
  /** Sign-in messages go to the page's own line when it has one, otherwise to a toast. */
  function tell(text, kind) { if ($('connect-msg')) say('connect-msg', text, kind); else if (text) toast(text); }
  const cancelled = err => err && (err.code === 4001 || /reject|cancel|denied|declined/i.test(err.message || ''));

  /* The header's menu: the wallets to sign in with; once signed in, the account's wallets, linking and signing out. */
  function menu() {
    const acct = document.querySelector('.bar .acct');
    if (!acct) return null;
    let m = $('hdr-menu');
    if (!m) { m = el('div', { id: 'hdr-menu', class: 'more-menu acct-menu', hidden: true }); acct.append(m); }
    return m;
  }
  const closeMenu = () => { const m = $('hdr-menu'); if (m) m.hidden = true; };

  async function headerConnect() {
    const m = menu();
    if (!m) return;
    if (!m.hidden) return closeMenu();
    if (!state.token) {
      if (!state.wallets.length) {
        if (!isPhone()) return toast(NO_WALLET);
        // On a phone: open this page in a wallet app's browser, where it connects as it would on a computer.
        m.replaceChildren(
          el('p', { class: 'acct-menu-note' }, 'No wallet in this browser. Open this page in your wallet app: you sign in there, and nothing is moved or approved.'),
          ...walletApps().map(w => el('a', { class: 'wallet-app', href: w.href, rel: 'noopener' }, el('strong', {}, w.name), el('span', {}, w.chains))),
          el('p', { class: 'acct-menu-note' }, 'Not installed? The link opens its download page.'));
        m.hidden = false;
        return;
      }
      m.replaceChildren(el('p', { class: 'acct-menu-note' }, 'Sign in with a wallet. It only proves you own it: nothing is moved or approved.'),
        ...state.wallets.map(w => el('button', { type: 'button', onclick: async () => { closeMenu(); await connect(w); if (connected() && !state.token) await signIn(w.kind); } }, w.info.name)));
      m.hidden = false;
      return;
    }
    m.replaceChildren(el('p', { class: 'acct-menu-note' }, 'Loading your wallets…'));
    m.hidden = false;
    try {
      const me = await api('GET', '/v1/me');
      const a = me.account;
      const rows = [];
      const line = (label, addr, kind) => {
        const other = kind === 'evm' ? a.solana_wallet : a.wallet;
        rows.push(el('p', { class: 'acct-menu-note' }, `${label}: `, addr ? el('code', {}, short(addr)) : 'none',
          addr && other ? [' · ', el('button', { type: 'button', class: 'link', onclick: () => unlink(kind) }, 'Unlink')] : null));
        if (!addr) {
          const choices = state.wallets.filter(w => w.kind === kind);
          rows.push(choices.length
            ? el('div', { class: 'acct-menu-row' }, ...choices.map(w => el('button', { type: 'button', onclick: () => link(w) }, `Link ${w.info.name}`)))
            : el('p', { class: 'acct-menu-note' }, kind === 'solana' ? 'To link one, open this page with Phantom, Solflare or MetaMask (with Solana) installed.' : 'To link one, open this page with MetaMask, Rabby or Coinbase Wallet installed.'));
        }
      };
      line('EVM wallet', a.wallet, 'evm');
      line('Solana wallet', a.solana_wallet, 'solana');
      rows.push(el('a', { href: '/points', class: 'acct-menu-link' }, 'RektBull Points'));
      rows.push(el('button', { type: 'button', onclick: signOut }, 'Sign out'));
      m.replaceChildren(...rows);
    } catch (err) { m.replaceChildren(el('p', { class: 'acct-menu-note' }, err.message)); }
  }

  async function connect(w) {
    let dropped = false; // another wallet than the one signed in: the session ends, and the listeners hear it
    try {
      if (w.kind === 'solana') {
        const res = await w.wallet.features['standard:connect'].connect();
        const accts = (res && res.accounts) || w.wallet.accounts || [];
        const account = accts.find(x => (x.chains || []).includes(SOL_CHAIN)) || accts[0];
        if (!account) throw new Error('The wallet didn\'t share a Solana account.');
        state.sol = { wallet: w.wallet, account, address: account.address };
        if (state.kind === 'solana' && state.signedAs && state.signedAs !== account.address) { dropped = !!state.token; forget(); }
      } else {
        state.wallet = w; state.provider = w.provider;
        const [addr] = await request('eth_requestAccounts');
        if (state.kind === 'evm' && state.signedAs && state.signedAs.toLowerCase() !== addr.toLowerCase()) { dropped = !!state.token; forget(); }
        state.address = addr;
      }
      render();
      if ($('connect-msg')) say('connect-msg', state.token ? 'Signed in.' : 'Connected. Now sign in: it only proves you own this wallet, and costs nothing.');
      if (state.token || dropped) notify();
    } catch (err) {
      if (dropped) notify();
      if (w.kind === 'solana') state.sol = null; else { state.provider = null; state.wallet = null; }
      render(); tell(cancelled(err) ? 'You cancelled in your wallet.' : err.message, 'bad');
    }
  }

  const b64 = bytes => btoa(String.fromCharCode(...bytes));
  /** Base58 (Bitcoin's alphabet), how Solana writes signatures and addresses. */
  function base58(bytes) {
    const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    let n = 0n;
    for (const b of bytes) n = (n << 8n) | BigInt(b);
    let out = '';
    while (n > 0n) { out = A[Number(n % 58n)] + out; n /= 58n; }
    for (const b of bytes) { if (b !== 0) break; out = '1' + out; }
    return out;
  }
  /** The signature for a challenge, from the connected wallet of that kind. */
  async function signChallenge(ch) {
    if (ch.kind === 'solana') {
      await guard().solanaMessage(ch.message, { address: state.sol.address });
      const [out] = await state.sol.wallet.features['solana:signMessage'].signMessage({ account: state.sol.account, message: new TextEncoder().encode(ch.message) });
      return b64(out.signature);
    }
    return request('personal_sign', [hexUtf8(ch.message), state.address]);
  }
  const chainId = async () => Number(await request('eth_chainId'));

  function remember(out, kind, address) {
    state.token = out.token; state.kind = kind; state.signedAs = address;
    try { sessionStorage.setItem('rb_token', out.token); sessionStorage.setItem('rb_wallet', address); sessionStorage.setItem('rb_kind', kind); } catch { /* fine */ }
  }

  /** Signs in with the connected wallet of `kind` (by default the Solana one only when no EVM wallet is connected). */
  async function signIn(kind) {
    kind = kind === 'solana' || kind === 'evm' ? kind : (!state.provider && state.sol ? 'solana' : 'evm');
    try {
      const address = kind === 'solana' ? state.sol?.address : state.address;
      if (!address) throw new Error('Connect a wallet first.');
      const ch = await api('POST', '/v1/auth/nonce', kind === 'solana' ? { kind, address } : { address, chain_id: await chainId() });
      const out = await api('POST', '/v1/auth/verify', { challenge_id: ch.challenge_id, signature: await signChallenge(ch) });
      remember(out, kind, address);
      render();
      tell('Signed in.', 'ok');
      await attachReferral();
      notify();
    } catch (err) { tell(cancelled(err) ? 'You cancelled in your wallet. Nothing was signed.' : err.message, 'bad'); }
  }

  /* Referrals (docs/REFERRALS.md): a ?ref= link is kept for 30 days, and added to the account at its first sign-in. */
  const REF_KEY = 'rb_ref';
  const REF_RE = /^[a-z0-9][a-z0-9_-]{2,23}$/;
  function keepReferral() {
    const code = String(new URLSearchParams(location.search).get('ref') || '').trim().toLowerCase();
    if (!REF_RE.test(code)) return;
    try { localStorage.setItem(REF_KEY, JSON.stringify({ code, at: Date.now() })); } catch { /* fine: it applies only to this visit */ }
    state.ref = code;
    api('GET', `/v1/referrals/codes/${code}`).then(r => {
      if (!r.valid) return;
      toast(`Invited with code ${code}: sign up to get ${r.terms.referee_cash_pct}% of your fees back in cash and ${r.terms.referee_points_pct}% in RektBull Points, for ${r.terms.months} months.`);
    }).catch(() => {});
  }
  function keptReferral() {
    if (state.ref) return state.ref;
    try {
      const r = JSON.parse(localStorage.getItem(REF_KEY) || 'null');
      if (r && REF_RE.test(r.code) && Date.now() - r.at < 30 * 86400e3) return r.code;
    } catch { /* fine */ }
    return null;
  }
  const dropReferral = () => { state.ref = null; try { localStorage.removeItem(REF_KEY); } catch { /* fine */ } };
  async function attachReferral() {
    const code = keptReferral();
    if (!code) return;
    try {
      const r = await api('POST', '/v1/referrals/attach', { code });
      dropReferral();
      if (!r.already) toast(`Signed up with referral code ${code}: cash back and extra RektBull Points on your fees until ${new Date(r.ends_at).toLocaleDateString()}.`);
    } catch (err) {
      if (err.status && err.status < 500) dropReferral(); // not for this account (its own, too late, or another code): forget it
    }
  }

  /** Links a wallet of the other kind to the signed-in account: it signs a link message, like a sign-in. */
  async function link(w) {
    closeMenu();
    try {
      await connect(w);
      const address = w.kind === 'solana' ? state.sol?.address : state.address;
      if (!address) return;
      const ch = await api('POST', '/v1/auth/link/nonce', w.kind === 'solana' ? { kind: 'solana', address } : { kind: 'evm', address, chain_id: await chainId() });
      const out = await api('POST', '/v1/auth/link/verify', { challenge_id: ch.challenge_id, signature: await signChallenge(ch) });
      remember(out, state.kind, state.signedAs);
      toast(`Linked ${short(address)} to your account.`);
      notify();
    } catch (err) { toast(cancelled(err) ? 'You cancelled in your wallet. Nothing was linked.' : err.message); }
  }

  async function unlink(kind) {
    closeMenu();
    try {
      let out; let confirmEnds;
      // Automatic trading the wallet approved ends with it: the server says what, and asks first. The answer names the
      // wallet and the list shown; if either changed before it arrived, the server asks again (once more here).
      for (let tries = 0; !out; tries++) {
        try { out = await api('POST', '/v1/auth/unlink', { kind, ...(confirmEnds ? { confirm_ends: confirmEnds } : {}) }); } catch (err) {
          if (err.data?.code !== 'ends_automatic' || tries > 1) throw err;
          if (!window.confirm(err.message)) return toast('Nothing was unlinked.');
          confirmEnds = err.data.confirm;
        }
      }
      remember(out, state.kind, state.signedAs);
      toast(kind === 'solana' ? 'Solana wallet unlinked.' : out.ended ? 'EVM wallet unlinked, and the automatic trading it approved ended.' : 'EVM wallet unlinked.');
      notify();
    } catch (err) { toast(err.message); }
  }

  function signOut() {
    closeMenu();
    forget();
    state.signedAs = null; state.kind = null;
    try { sessionStorage.removeItem('rb_wallet'); sessionStorage.removeItem('rb_kind'); } catch { /* fine */ }
    render();
    toast('Signed out.');
    notify();
  }

  function notify() { for (const f of listeners) Promise.resolve(f()).catch(err => console.error(err)); }

  // Chains a wallet may not have yet: offered to it to add (EIP-3085) when it can't switch to one.
  const ADDABLE = {
    '0x38': { chainId: '0x38', chainName: 'BNB Smart Chain', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: ['https://bsc-dataseed.bnbchain.org'], blockExplorerUrls: ['https://bscscan.com'] },
    // The Trade desk's chains added 30 November 2026 (docs/CHAINS.md): each RPC answered eth_chainId with its own id.
    '0x1237': { chainId: '0x1237', chainName: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://rpc.mainnet.chain.robinhood.com'], blockExplorerUrls: ['https://robin.etherscan.io'] },
    '0x89': { chainId: '0x89', chainName: 'Polygon', nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 }, rpcUrls: ['https://polygon-bor-rpc.publicnode.com'], blockExplorerUrls: ['https://polygonscan.com'] },
    '0x3e7': { chainId: '0x3e7', chainName: 'HyperEVM', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: ['https://rpc.hyperliquid.xyz/evm'], blockExplorerUrls: ['https://hyperevmscan.io'] },
    '0xa86a': { chainId: '0xa86a', chainName: 'Avalanche C-Chain', nativeCurrency: { name: 'Avalanche', symbol: 'AVAX', decimals: 18 }, rpcUrls: ['https://api.avax.network/ext/bc/C/rpc'], blockExplorerUrls: ['https://snowtrace.io'] },
    '0x8f': { chainId: '0x8f', chainName: 'Monad', nativeCurrency: { name: 'Monad', symbol: 'MON', decimals: 18 }, rpcUrls: ['https://rpc.monad.xyz'], blockExplorerUrls: ['https://monadscan.com'] },
    '0x13b2': { chainId: '0x13b2', chainName: 'Arc', nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 }, rpcUrls: ['https://rpc.mainnet.arc.io'], blockExplorerUrls: ['https://arc.etherscan.io'] },
    '0xa': { chainId: '0xa', chainName: 'OP Mainnet', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://mainnet.optimism.io'], blockExplorerUrls: ['https://optimistic.etherscan.io'] },
    '0x82': { chainId: '0x82', chainName: 'Unichain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://mainnet.unichain.org'], blockExplorerUrls: ['https://uniscan.xyz'] },
  };
  async function switchChain(chainId) {
    chainId = String(chainId).toLowerCase();
    if ((await request('eth_chainId')).toLowerCase() === chainId) return;
    try {
      await request('wallet_switchEthereumChain', [{ chainId }]);
    } catch (err) {
      if (err.code !== 4902 || !ADDABLE[chainId]) throw err;
      await request('wallet_addEthereumChain', [ADDABLE[chainId]]);
    }
  }

  /* What the built page doesn't hold, because it changes after a deploy (src/pages/siteState.js, GET /v1/site): the
   * admin's banner, paused or hidden services and agents, a hidden desk's notice, today's prices; and a data page's
   * "At a glance" facts (GET /v1/glance). Put in as text: nothing from the API becomes markup. Until it answers (or if
   * it doesn't), the page shows what it was built with. */
  const inside = href => typeof href === 'string' && /^\/(?!\/)[a-z0-9/_#?=&.-]*$/i.test(href);
  async function applySite() {
    const glance = document.querySelector('[data-glance]');
    if (glance) {
      fetch('/v1/glance?page=' + encodeURIComponent(location.pathname)).then(r => (r.ok ? r.json() : null)).then(d => {
        const f = d && d.facts;
        if (!f || !Array.isArray(f.items) || !f.items.length) return;
        glance.replaceChildren(el('section', { class: 'card glance', 'aria-labelledby': 'glance-h' },
          el('h2', { id: 'glance-h' }, 'At a glance'),
          el('ul', null, f.items.map(i => el('li', null, inside(i.href) ? el('a', { href: i.href }, i.text) : i.text, ' ', el('span', { class: 'source' }, i.source)))),
          el('p', { class: 'source' }, `As of ${f.as_of} UTC. Facts from the sources named; none is advice.`)));
      }).catch(() => {});
    }
    if (!document.querySelector('[data-banner], [data-svc], [data-agent], [data-agent-links], [data-fill]')) return;
    let s;
    try { const r = await fetch('/v1/site'); if (!r.ok) return; s = await r.json(); } catch { return; }
    for (const n of document.querySelectorAll('[data-svc]')) { const v = s.services && s.services[n.dataset.svc]; if (v) n.hidden = v === 'hidden'; }
    for (const n of document.querySelectorAll('[data-agent]')) { const v = s.agents && s.agents[n.dataset.agent]; if (v) n.hidden = v !== 'active'; }
    for (const n of document.querySelectorAll('[data-fill]')) { const v = s.fills && s.fills[n.dataset.fill]; if (typeof v === 'string') n.textContent = v; }
    const links = document.querySelector('[data-agent-links]');
    if (links && Array.isArray(s.agent_links)) links.replaceChildren(...s.agent_links.flatMap((a, i) => [...(i ? [' · '] : []), el('a', { href: '/agents/' + encodeURIComponent(a.slug) }, a.name)]));
    const slot = document.querySelector('[data-banner]');
    if (!slot) return;
    const parts = [];
    const here = s.pages && s.pages[location.pathname];
    if (here && here.notice) parts.push(el('p', { class: 'notice wrap', role: 'note', 'data-service-notice': '' }, here.notice));
    if (here && here.noindex) {
      const canonical = document.querySelector('link[rel="canonical"]');
      if (canonical) canonical.remove();
      if (!document.querySelector('meta[name="robots"]')) document.head.append(el('meta', { name: 'robots', content: 'noindex' }));
    }
    const b = s.banner;
    if (b && b.text) parts.push(el('div', { class: 'site-banner' + (b.level === 'warn' ? ' warn' : ''), role: 'status' }, el('div', { class: 'wrap' }, b.text, inside(b.link) ? [' ', el('a', { href: b.link }, 'More')] : [])));
    slot.replaceChildren(...parts);
  }

  document.addEventListener('DOMContentLoaded', () => {
    keepReferral();
    applySite();
    const btn = $('signin');
    if (btn) btn.addEventListener('click', () => signIn());
    const head = $('hdr-connect');
    if (head) head.addEventListener('click', headerConnect);
    // The phone tab bar: the page you're on, and Account opens the same menu as the header's button.
    const tabs = document.querySelector('.tabbar');
    if (tabs) {
      const here = location.pathname;
      for (const a of tabs.querySelectorAll('a[data-tab]')) if (here === a.dataset.tab || here.startsWith(a.dataset.tab + '/')) a.setAttribute('aria-current', 'page');
      const acct = $('tab-account');
      if (acct && head) acct.addEventListener('click', e => { e.stopPropagation(); window.scrollTo({ top: 0 }); headerConnect(); });
    }
    document.addEventListener('click', e => { const m = $('hdr-menu'); if (m && !m.hidden && !e.target.closest('.bar .acct')) closeMenu(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
    render();
    if (state.token) notify();
    // The header's More menu: kept on screen, closed by a click elsewhere or Escape.
    const more = document.querySelector('.bar .more');
    if (more) {
      more.addEventListener('toggle', () => {
        const menu = more.querySelector('.more-menu');
        menu.classList.remove('left');
        if (more.open && menu.getBoundingClientRect().left < 8) menu.classList.add('left');
      });
      document.addEventListener('click', e => { if (more.open && !more.contains(e.target)) more.open = false; });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && more.open) { more.open = false; more.querySelector('summary').focus(); } });
    }
  });

  /* What things cost, and what to say when a run needs paying for. */
  const catalog = { products: {}, free_points: null, ready: null };
  catalog.ready = api('GET', '/v1/catalog').then(c => {
    for (const p of c.products) catalog.products[p.id] = p;
    catalog.free_points = c.free_points;
    return catalog;
  }).catch(() => catalog);

  /** " · 1 point or $0.25", " · $3.00 (in Safety Pro's AI allowance)" */
  function priceLabel(p) {
    if (!p) return '';
    if (p.paused) return ' · paused for now';
    if (p.price_cents === 0) return ' · free (signed in)';
    return ` · ${p.points ? `${p.points} point${p.points === 1 ? '' : 's'} or ` : ''}${p.price_usd}${p.in_pro_ai_allowance ? ' (in Safety Pro\'s AI allowance)' : ''}`;
  }

  /** The message for a 402: how to pay, and the Safety Pro nudge. */
  function paymentMessage(p, err) {
    const per = catalog.free_points?.per_month || 30;
    const pro = catalog.products.pro_30d;
    const proText = pro ? ` Safety Pro covers it, and every other Safety desk check, for ${pro.price_usd} for 30 days.` : '';
    if (!state.token) {
      return p.points
        ? `Sign in with your wallet below (free): you get ${per} free points a month, and this costs ${p.points}.`
        : `${p.title} costs ${p.price_usd}. Sign in below, then top up credits or get Safety Pro.`;
    }
    const bal = err?.data?.credits_balance_cents;
    const credits = `${p.price_usd} from credits${bal !== undefined ? ` (you have ${usd(bal)})` : ''}`;
    if (p.points) return `You've used this month's free points.${proText} Or pay ${credits}. You weren't charged.`;
    return `${p.title} costs ${credits}.${p.in_pro_ai_allowance ? ` Safety Pro's AI allowance covers it, and resets every 30 days.` : proText} You weren't charged.`;
  }

  /** "Paid with 5 free points", "Paid with your Safety Pro pass", ... */
  function paidLabel(run) {
    if (!run?.paid_with) return '';
    const how = {
      points: `${run.points} free point${run.points === 1 ? '' : 's'}`, pass: 'your Safety Pro pass',
      credits: `${usd(run.price_cents || 0)} from credits`, x402: `${usd(run.price_cents || 0)} by x402`, free: 'a free check',
    }[run.paid_with] || run.paid_with;
    return ` · Paid with ${how}, charged because it completed`;
  }

  /* A small Markdown reader for AI-written text (reports, summaries): headings, lists, paragraphs, bold and code.
   * Builds text nodes only; the report's text is never parsed as HTML. */
  function markdown(text) {
    const out = [];
    let list = null;
    const inline = s => {
      const nodes = [];
      const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
      let last = 0, m;
      while ((m = re.exec(s))) {
        if (m.index > last) nodes.push(s.slice(last, m.index));
        nodes.push(m[0].startsWith('**') ? el('strong', {}, m[0].slice(2, -2)) : el('code', {}, m[0].slice(1, -1)));
        last = re.lastIndex;
      }
      if (last < s.length) nodes.push(s.slice(last));
      return nodes;
    };
    for (const raw of String(text).split('\n')) {
      const line = raw.trimEnd();
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      const li = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
      if (li) {
        if (!list) { list = el(/^\s*\d/.test(line) ? 'ol' : 'ul', {}); out.push(list); }
        list.append(el('li', {}, inline(li[1])));
        continue;
      }
      list = null;
      if (h) out.push(el(h[1].length <= 2 ? 'h3' : 'h4', {}, inline(h[2])));
      else if (line.trim()) out.push(el('p', {}, inline(line)));
    }
    return out;
  }

  /* Sending prepared calls from the wallet. */
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function receipt(hash) {
    for (let k = 0; k < 90; k++) {
      const r = await request('eth_getTransactionReceipt', [hash]).catch(() => null);
      if (r) return r;
      await sleep(2000);
    }
    throw new Error('The transaction hasn\'t confirmed yet. It may still go through; check your wallet.');
  }
  const unsupported = err => err && err.code !== 4001 && (err.code === 4200 || err.code === -32601 || err.code === 5700 || err.code === 5710 || /not supported|does not exist|unsupported|method not found/i.test(err.message || ''));

  /**
   * Sends prepared calls ({ chain_id, atomic, calls }): as one bundle where
   * the wallet can (all or nothing when atomic), otherwise one at a time, in
   * order, stopping at the first that fails. Returns the transaction hashes.
   */
  async function sendCalls(p, progress = () => {}) {
    try {
      const sent = await request('wallet_sendCalls', [{ version: '2.0.0', chainId: p.chain_id, from: state.address, atomicRequired: !!p.atomic, calls: p.calls.map(c => ({ to: c.to, data: c.data, value: c.value })) }]);
      const id = typeof sent === 'string' ? sent : sent?.id;
      for (let k = 0; k < 90; k++) {
        const s = await request('wallet_getCallsStatus', [id]);
        const code = Number(s?.status);
        if (code === 200 || s?.status === 'CONFIRMED') return (s.receipts || []).map(r => r.transactionHash);
        if (code >= 400) throw new Error('The wallet says it failed onchain. Nothing was changed.');
        await sleep(2000);
      }
      throw new Error('It hasn\'t confirmed yet. Check your wallet.');
    } catch (err) {
      if (!unsupported(err)) throw err;
    }
    // One at a time: every step checked first, so a step the guard would refuse stops the run before anything is sent.
    await check('wallet_sendCalls', [{ version: '2.0.0', chainId: p.chain_id, from: state.address, calls: p.calls.map(c => ({ to: c.to, data: c.data, value: c.value })) }]);
    const hashes = [];
    for (const c of p.calls) {
      const hash = await request('eth_sendTransaction', [{ from: state.address, to: c.to, data: c.data, value: c.value }]);
      hashes.push(hash);
      progress(`Sent ${hashes.length} of ${p.calls.length}. Waiting for it to confirm…`);
      const r = await receipt(hash);
      if (Number(r.status) !== 1) throw new Error(hashes.length === 1 ? 'The first step failed onchain. Nothing else was sent.' : `Step ${hashes.length} (${c.label}) failed onchain; the steps before it went through, and nothing after it was sent.`);
    }
    return hashes;
  }

  window.RB = {
    walletApps, isPhone,
    sendCalls, sleep, markdown, toast,
    state, el, say, api, short, usd, request, check, switchChain, catalog, priceLabel, paymentMessage, paidLabel,
    onSignedIn: f => listeners.push(f),
    signedIn: () => !!state.token,
    connect, signIn, link, SOL_CHAIN, base58, solSend, solSign, solCanSign, signClock,
    // Signs a plain message with the connected wallet of a kind ('evm' or 'solana'): a referral withdrawal.
    signText: (kind, message) => signChallenge({ kind, message }),
  };
})();
