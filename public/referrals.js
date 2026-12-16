/* Referrals (Points page, docs/REFERRALS.md): your link, what it has earned, and withdrawing the cash. A withdrawal
   is signed by the wallet that receives it (your own linked wallet; nothing else can be named), and RektBull's payout
   wallet sends it. This page never sees a key. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  const usd = v => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const num = (v, d = 0) => Number(v).toLocaleString('en-US', { maximumFractionDigits: d });
  let data = null;

  document.addEventListener('DOMContentLoaded', () => {
    $('ref-copy').addEventListener('click', copy);
    $('ref-code-save').addEventListener('click', saveCode);
    $('ref-go').addEventListener('click', withdraw);
    $('ref-asset').addEventListener('change', note);
  });
  RB.onSignedIn(() => load().catch(err => say('ref-msg', err.message, 'bad')));
  api('GET', '/v1/referrals/terms').then(showTerms).catch(() => {});

  function showTerms(t) {
    $('ref-terms').textContent = `Share your link. For ${t.months} months after each friend signs up with it, you get ${t.referrer_cash_pct}% of the trading fees they pay RektBull in cash and ${t.referrer_points_pct}% in RektBull Points, and they get ${t.referee_cash_pct}% back in cash and ${t.referee_points_pct}% in Points. Cash is withdrawable ${t.hold_hours} hours after it's earned, to your own wallet, in ${t.assets.map(a => a.label).join(', ')}.`;
  }

  const FROZEN = 'Withdrawals from this account are paused while it\'s reviewed. Contact support.';

  async function load() {
    if (!RB.signedIn()) return;
    data = await api('GET', '/v1/referrals');
    const d = data;
    showTerms(d.terms);
    $('ref-signedout').hidden = true;
    $('ref-body').hidden = false;
    $('ref-link').value = d.link;
    $('ref-custom').hidden = d.custom;
    $('ref-by').hidden = !d.referred_by?.active;
    if (d.referred_by?.active) $('ref-by').textContent = `You signed up with code ${d.referred_by.code}: ${d.terms.referee_cash_pct}% of your fees back in cash and ${d.terms.referee_points_pct}% in Points, until ${new Date(d.referred_by.ends_at).toLocaleDateString()}.`;
    const tile = (label, value) => el('div', { class: 'tile' }, el('span', { class: 'small muted' }, label), el('h3', {}, value));
    $('ref-stats').replaceChildren(
      tile('Friends signed up', `${num(d.referred)}${d.active !== d.referred ? ` (${num(d.active)} earning)` : ''}`),
      tile('Earned from friends', usd(d.earned_as_referrer_usd)),
      tile('Points from friends', num(d.points_from_referrals, 2)),
      ...(d.partner_pct !== null ? [tile('Your partner rate', `${d.partner_pct}%`)] : []),
    );
    const b = d.balance;
    $('ref-balance').replaceChildren(
      tile('Ready to withdraw', usd(b.withdrawable)),
      tile(`On its ${d.terms.hold_hours}-hour hold`, usd(b.on_hold)),
      tile('Being sent', usd(b.pending)),
      tile('Withdrawn', usd(b.withdrawn)),
    );
    const keep = $('ref-asset').value;
    $('ref-asset').replaceChildren(...d.terms.assets.map(a => el('option', { value: a.id, disabled: !a.open }, `${a.label}${a.open ? ` (from ${usd(a.min_usd)})` : ' (opening soon)'}`)));
    const firstOpen = d.terms.assets.find(a => a.open);
    $('ref-asset').value = d.terms.assets.some(a => a.id === keep && a.open) ? keep : (firstOpen ? firstOpen.id : d.terms.assets[0].id);
    $('ref-go').disabled = d.frozen || !firstOpen || b.withdrawable <= 0;
    if (d.frozen) say('ref-msg', FROZEN, 'bad');
    note();
    history(d.withdrawals);
  }

  function note() {
    if (!data) return;
    const a = data.terms.assets.find(x => x.id === $('ref-asset').value);
    if (!a) return;
    const limit = data.daily_limit_usd === null || data.daily_limit_usd === undefined ? 'No daily limit on your account' : `Up to ${usd(data.daily_limit_usd)} a day goes out at once; more waits for the team to check it`;
    const review = data.reviewed_over_usd ? `; over ${usd(data.reviewed_over_usd)}, the team checks it first` : '';
    $('ref-withdraw-note').textContent = `It goes to your own ${a.wallet_kind === 'solana' ? 'Solana' : 'EVM'} wallet, which signs the request (a signature only). ${limit}${review}. A wallet linked in the last ${data.terms.new_wallet_hours} hours can't receive one yet.`;
  }

  async function copy() {
    try { await navigator.clipboard.writeText($('ref-link').value); say('ref-msg', 'Link copied.', 'ok'); } catch { $('ref-link').select(); say('ref-msg', 'Select the link and copy it.'); }
  }

  async function saveCode() {
    const code = $('ref-code').value.trim();
    if (!code) return;
    if (!window.confirm(`Use "${code.toLowerCase()}" as your code? It can only be chosen once, and links you've already shared stop working.`)) return;
    try { await api('PUT', '/v1/referrals/code', { code }); } catch (err) { say('ref-msg', err.message, 'bad'); return; }
    // The page shows the new link before it says the code is saved, so the two never disagree.
    // A frozen account keeps its notice: why Withdraw is off, and who to contact.
    try { await load(); say('ref-msg', data.frozen ? `Your code is saved. ${FROZEN}` : 'Your code is saved.', data.frozen ? 'bad' : 'ok'); } catch (err) { say('ref-msg', `Your code is saved, but the page couldn't refresh (${err.message}). Reload it to see your new link.`, 'bad'); }
  }

  async function withdraw() {
    const asset = $('ref-asset').value;
    const a = data.terms.assets.find(x => x.id === asset);
    const amount = $('ref-amount').value;
    $('ref-go').disabled = true;
    try {
      const p = await api('POST', '/v1/referrals/withdrawals', { asset, ...(amount ? { amount_usd: Number(amount) } : {}) });
      const kind = p.sign_with;
      // Signed in from an earlier page, the wallet may not be connected on this one: connect it first.
      const live = () => (kind === 'solana' ? RB.state.sol : RB.state.provider);
      if (!live()) {
        const w = RB.state.wallets.find(x => x.kind === (kind === 'solana' ? 'solana' : 'evm'));
        if (w) await RB.connect(w);
      }
      const connected = live() && (kind === 'solana' ? RB.state.sol?.address : RB.state.address);
      if (!connected || (kind === 'solana' ? connected : String(connected).toLowerCase()) !== p.to_address) {
        throw new Error(`Connect the receiving wallet ${short(p.to_address)} to sign the withdrawal (it's your linked ${kind === 'solana' ? 'Solana' : 'EVM'} wallet).`);
      }
      say('ref-msg', `Sign the withdrawal of ${usd(p.amount_usd)} in ${a.label} with ${short(p.to_address)} (a signature only, nothing is sent from it)…`);
      const signature = await RB.signText(kind, p.message);
      const w = await api('POST', `/v1/referrals/withdrawals/${p.id}/sign`, { signature });
      say('ref-msg', w.status === 'review' ? `Requested: ${w.status_detail}.` : `Requested: ${usd(w.amount_usd)} in ${a.label} is on its way to ${short(w.to_address)}.`, 'ok');
      $('ref-amount').value = '';
      await load();
    } catch (err) {
      say('ref-msg', err.message || String(err), 'bad');
      $('ref-go').disabled = false;
    }
  }

  const STATUS = { review: 'checked by the team first', queued: 'queued', sending: 'sent, confirming', sent: 'paid', failed: 'failed, back in your balance', rejected: 'refused, back in your balance', cancelled: 'cancelled, back in your balance' };
  async function cancel(w) {
    try {
      await api('POST', `/v1/referrals/withdrawals/${w.id}/cancel`);
      say('ref-msg', `Cancelled: ${usd(w.amount_usd)} is back in your balance.`, 'ok');
      await load();
    } catch (err) { say('ref-msg', err.message || String(err), 'bad'); }
  }
  function history(list) {
    if (!list.length) return $('ref-history').replaceChildren();
    $('ref-history').replaceChildren(el('h3', {}, 'Withdrawals'), el('ul', { class: 'small' }, ...list.map(w => el('li', {},
      `${new Date(w.created_at).toLocaleDateString()}: ${usd(w.amount_usd)} in ${w.label}${w.amount ? ` (${Number(w.amount).toLocaleString('en-US', { maximumSignificantDigits: 6 })} ${w.symbol})` : ''} to ${short(w.to_address)}, ${STATUS[w.status] || w.status}`,
      w.tx_url ? el('span', {}, ' · ', el('a', { href: w.tx_url, target: '_blank', rel: 'noopener' }, 'transaction')) : '',
      w.status === 'queued' || w.status === 'review' ? el('span', {}, ' · ', el('button', { class: 'btn linkish', type: 'button', onclick: () => cancel(w) }, 'Cancel')) : '',
    ))));
  }
})();
