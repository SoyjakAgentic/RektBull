"""
Copies one live pool between a coin and wrapped SOL from each DEX venue a budget may trade on beyond pump.fun (the
order program's DEX_VENUES) into programs/rektbull-orders/tests/dex_pools.json, for tests/dex.rs: the program's pool
check runs on real pool accounts in CI, so a layout that's wrong fails there. Read-only: public RPC reads.

For each venue: recent successful transactions calling one of its swaps, the pool where that swap takes it, the pool's
account, which side is wrapped SOL, and the vault holding it (the swap's own accounts name both vaults). Launchpads
(LaunchLab, DBC) only count with the coin as the base and wrapped SOL as the quote.

Usage: python3 -I scripts/dex_pool_fixtures.py [RPC URL]   (default: the public mainnet RPC)
"""
import base64, hashlib, json, os, sys, time, urllib.error, urllib.request

RPC = sys.argv[1] if len(sys.argv) > 1 else 'https://api.mainnet-beta.solana.com'
WSOL = 'So11111111111111111111111111111111111111112'
BASES = {'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'}  # USDC, USDT
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'programs', 'rektbull-orders', 'tests', 'dex_pools.json')
B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

def d(name): return hashlib.sha256(f'global:{name}'.encode()).digest()[:8]

# (name, program, [(swap id, where the pool is)], mint_a, mint_b or None, vault_a, vault_b, curve): as in DEX_VENUES.
VENUES = [
    ('raydium_amm', '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', [(b'\x09', 1), (b'\x0b', 1), (b'\x10', 1), (b'\x11', 1)], 400, 432, 336, 368, False),
    ('raydium_cpmm', 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', [(d('swap_base_input'), 3), (d('swap_base_output'), 3)], 168, 200, 72, 104, False),
    ('raydium_clmm', 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', [(d('swap'), 2), (d('swap_v2'), 2)], 73, 105, 137, 169, False),
    ('raydium_launchlab', 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj',
     [(d(n), 4) for n in ('buy_exact_in', 'buy_exact_out', 'sell_exact_in', 'sell_exact_out')], 205, 237, 269, 301, True),
    ('orca_whirlpool', 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', [(d('swap'), 2), (d('swap_v2'), 4)], 101, 181, 133, 213, False),
    ('meteora_dlmm', 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
     [(d(n), 0) for n in ('swap', 'swap2', 'swap_exact_out', 'swap_exact_out2', 'swap_with_price_impact', 'swap_with_price_impact2')], 88, 120, 152, 184, False),
    ('meteora_damm_v2', 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG', [(d('swap'), 1), (d('swap2'), 1)], 168, 200, 232, 264, False),
    ('meteora_dbc', 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN', [(d('swap'), 2), (d('swap2'), 2)], 136, None, 168, 200, True),
]

def b58d(s):
    n = 0
    for c in s: n = n * 58 + B58.index(c)
    raw = n.to_bytes((n.bit_length() + 7) // 8, 'big')
    return b'\0' * (len(s) - len(s.lstrip('1'))) + raw

def b58e(b):
    n = int.from_bytes(b, 'big'); s = ''
    while n: n, r = divmod(n, 58); s = B58[r] + s
    return '1' * (len(b) - len(b.lstrip(b'\0'))) + s

def rpc(method, params, must=True):
    body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}).encode()
    for attempt in range(6):  # public endpoints rate-limit: back off and retry
        try:
            time.sleep(0.4)
            r = json.load(urllib.request.urlopen(urllib.request.Request(RPC, body, {'content-type': 'application/json'}), timeout=30))
            if 'error' in r: raise RuntimeError(r['error'])
            return r['result']
        except (urllib.error.URLError, RuntimeError, TimeoutError, ConnectionError, json.JSONDecodeError):
            time.sleep(2 ** attempt)
    if must: raise SystemExit(f'{method} kept failing; pass a private RPC URL')
    return None  # one transaction the endpoint won't give: skip it

def account(address):
    v = rpc('getAccountInfo', [address, {'encoding': 'base64'}])['value']
    return v and {'owner': v['owner'], 'lamports': v['lamports'], 'data': base64.b64decode(v['data'][0])}

def find(name, program, swaps, ma, mb, va, vb, curve):
    before, seen = None, set()
    for _ in range(10):
        sigs = rpc('getSignaturesForAddress', [program, {'limit': 50, **({'before': before} if before else {})}])
        if not sigs: break
        before = sigs[-1]['signature']
        for s in sigs:
            if s['err']: continue
            tx = rpc('getTransaction', [s['signature'], {'encoding': 'json', 'maxSupportedTransactionVersion': 0}], must=False)
            if not tx: continue
            msg = tx['transaction']['message']; la = tx['meta'].get('loadedAddresses') or {}
            keys = msg['accountKeys'] + la.get('writable', []) + la.get('readonly', [])
            ixs = list(msg['instructions'])
            for inner in tx['meta'].get('innerInstructions') or []: ixs += inner['instructions']
            for ix in ixs:
                if keys[ix['programIdIndex']] != program: continue
                data = b58d(ix['data'])
                at = next((i for sid, i in swaps if data.startswith(sid)), None)
                if at is None: continue
                accs = [keys[i] for i in ix['accounts']]
                if accs[at] in seen: continue
                seen.add(accs[at])
                pool = account(accs[at])
                if not pool or pool['owner'] != program: continue
                p = pool['data']
                key = lambda o: b58e(p[o:o + 32])
                a, b = key(ma), (key(mb) if mb is not None else None)
                vault_b = account(key(vb))
                quote_is_wsol = b == WSOL or (b is None and vault_b and b58e(vault_b['data'][:32]) == WSOL)
                if quote_is_wsol and a != WSOL:
                    coin, wsol_vault = a, key(vb)
                elif not curve and a == WSOL and b:
                    coin, wsol_vault = b, key(va)
                else:
                    continue
                if wsol_vault not in accs or coin in BASES: continue  # a coin, not USDC or USDT
                print(f'{name}: pool {accs[at]}, coin {coin}, wrapped-SOL vault {wsol_vault} (from {s["signature"][:16]}…)')
                return {'venue': program, 'pool': accs[at], 'owner': pool['owner'], 'data': base64.b64encode(p).decode(), 'coin': coin, 'wsol_vault': wsol_vault,
                        'swap_id': list(next(sid for sid, i in swaps if data.startswith(sid))), 'pool_index': at, 'transaction': s['signature']}
    raise SystemExit(f'{name}: no pool with wrapped SOL in recent swaps')

# Saved after each venue; a rerun keeps the venues already there (delete the file to take them all again).
out = json.load(open(OUT)) if os.path.exists(OUT) else {}
for name, *rest in VENUES:
    if name in out: continue
    out[name] = find(name, *rest)
    with open(OUT, 'w') as f:
        json.dump({n: out[n] for n, *_ in VENUES if n in out}, f, indent=1)
        f.write('\n')
print('wrote', os.path.relpath(OUT))
