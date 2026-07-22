const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC = path.join(__dirname, 'public');
const BLOCKSCOUT = 'https://robinhoodchain.blockscout.com';
const RPC = process.env.ROBINHOOD_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
const BUBBLEMAPS_PARTNER_ID = process.env.BUBBLEMAPS_PARTNER_ID || '';
const HONEYPOT_API_URL = process.env.HONEYPOT_API_URL || '';
const BUBBLEMAPS_CLUSTER_API_URL = process.env.BUBBLEMAPS_CLUSTER_API_URL || '';
const PROVIDER_API_KEY = process.env.PROVIDER_API_KEY || '';


const json = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

async function getJson(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  let r;
  try {
    r = await fetch(url, { ...options, signal: controller.signal, headers: { accept: 'application/json', ...(options.headers || {}) } });
  } finally {
    clearTimeout(timeout);
  }
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return r.json();
}

async function safeGet(url) {
  try { return await getJson(url); } catch { return null; }
}


function providerUrl(template, address) {
  return template.replaceAll('{address}', encodeURIComponent(address)).replaceAll('{chainId}', '4663');
}

async function honeypotCheck(address) {
  if (!HONEYPOT_API_URL) return { status: 'unknown', reason: 'HONEYPOT_API_URL is not configured. Add a Robinhood Chain-compatible simulation provider in Render.' };
  try {
    const data = await getJson(providerUrl(HONEYPOT_API_URL, address), { headers: PROVIDER_API_KEY ? { authorization: `Bearer ${PROVIDER_API_KEY}`, 'x-api-key': PROVIDER_API_KEY } : {} });
    const root = data.result || data.data || data;
    const buyPassed = root.buyPassed ?? root.buy_passed ?? root.simulation?.buy?.success ?? root.buy?.success;
    const sellPassed = root.sellPassed ?? root.sell_passed ?? root.simulation?.sell?.success ?? root.sell?.success;
    const buyTax = n(root.buyTax ?? root.buy_tax ?? root.simulation?.buy?.tax);
    const sellTax = n(root.sellTax ?? root.sell_tax ?? root.simulation?.sell?.tax);
    const isHoneypot = root.isHoneypot ?? root.is_honeypot ?? root.honeypot;
    const tradingEnabled = root.tradingEnabled ?? root.trading_enabled;
    const conclusive = typeof isHoneypot === 'boolean' || typeof sellPassed === 'boolean';
    if (!conclusive) return { status: 'unknown', reason: 'The configured provider returned no conclusive sell-simulation result.', rawProvider: true };
    const risk = isHoneypot === true || sellPassed === false;
    return { status: risk ? 'risk' : 'pass', buyPassed: buyPassed !== false, sellPassed: sellPassed !== false && !risk, buyTax, sellTax, tradingEnabled, buyMessage: root.buyMessage || root.buy_message || 'Provider simulation result', sellMessage: root.sellMessage || root.sell_message || (risk ? 'Sell simulation failed or honeypot was reported.' : 'Sell simulation passed.'), providerConfigured: true };
  } catch (e) { return { status: 'unknown', reason: `Honeypot provider error: ${e.message}` }; }
}

async function clusterCheck(address) {
  if (!BUBBLEMAPS_CLUSTER_API_URL) return { available: false, reason: 'BUBBLEMAPS_CLUSTER_API_URL is not configured.' };
  try {
    const data = await getJson(providerUrl(BUBBLEMAPS_CLUSTER_API_URL, address), { headers: PROVIDER_API_KEY ? { authorization: `Bearer ${PROVIDER_API_KEY}`, 'x-api-key': PROVIDER_API_KEY } : {} });
    const root = data.result || data.data || data;
    let value = n(root.largestClusterPct ?? root.largest_cluster_pct ?? root.largestClusterPercentage ?? root.largest_cluster_percentage);
    if (value == null && Array.isArray(root.clusters)) value = Math.max(...root.clusters.map(c => n(c.percentage ?? c.share ?? c.supplyPercentage)).filter(v => v != null));
    if (value != null && value <= 1) value *= 100;
    return value == null || !Number.isFinite(value) ? { available: false, reason: 'The configured cluster provider returned no largest-cluster percentage.' } : { available: true, largestClusterPct: Math.max(0, Math.min(100, value)), source: 'configured Bubblemaps-compatible provider' };
  } catch (e) { return { available: false, reason: `Cluster provider error: ${e.message}` }; }
}

async function rpc(method, params) {
  const r = await getJson(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  if (r.error) throw new Error(r.error.message || 'RPC error');
  return r.result;
}

async function ethCall(to, data) {
  try {
    const result = await rpc('eth_call', [{ to, data }, 'latest']);
    return typeof result === 'string' ? result : null;
  } catch { return null; }
}

function decodeAddressWord(hex) {
  if (!hex || !/^0x[0-9a-fA-F]{64}$/.test(hex)) return null;
  const value = `0x${hex.slice(-40)}`;
  return /^0x0{40}$/i.test(value) ? null : value;
}

function normalizeAddress(value) {
  const v = String(value || '').trim();
  return /^0x[a-fA-F0-9]{40}$/.test(v) ? v : null;
}

function n(value) {
  const x = Number(value);
  return Number.isFinite(x) ? x : null;
}

function selectPair(pairs, address) {
  if (!Array.isArray(pairs)) return null;
  const a = address.toLowerCase();
  const filtered = pairs.filter(p => {
    const chain = String(p.chainId || '').toLowerCase();
    const matchesChain = chain.includes('robinhood') || chain === '4663';
    const matchesToken = [p.baseToken?.address, p.quoteToken?.address].some(x => String(x || '').toLowerCase() === a);
    return matchesChain && matchesToken;
  });
  return (filtered.length ? filtered : pairs.filter(p => [p.baseToken?.address, p.quoteToken?.address].some(x => String(x || '').toLowerCase() === a)))
    .sort((x, y) => (n(y.liquidity?.usd) || 0) - (n(x.liquidity?.usd) || 0))[0] || null;
}

function detectFunctions(source = '') {
  const s = source.toLowerCase();
  const has = (...terms) => terms.some(t => s.includes(t));
  return {
    mint: has('function mint(', '_mint('),
    blacklist: has('blacklist', 'blocklist', 'isblacklisted'),
    pause: has('pausable', 'function pause(', '_pause('),
    fees: has('taxfee', 'buytax', 'selltax', 'marketingfee', 'setfee', 'settax'),
    maxTx: has('maxtx', 'maxtransaction', 'maxwallet'),
    upgradeable: has('upgradeable', 'delegatecall', 'implementation()', 'transparentupgradeableproxy', 'uups'),
    ownership: has('ownable', 'owner()', 'onlyowner')
  };
}

function scoreReport({ token, pair, contract, holders }) {
  let score = 100;
  const checks = [];
  const add = (label, status, detail, impact = 0) => { checks.push({ label, status, detail, impact }); if (status === 'risk') score -= impact; if (status === 'warn') score -= Math.ceil(impact / 2); };

  const verified = !!(contract?.is_verified || contract?.is_verified_via_sourcify || contract?.source_code);
  add('Source code', verified ? 'pass' : 'warn', verified ? 'Contract source is verified on Blockscout.' : 'Source code is not verified; behavior cannot be fully inspected.', 24);

  const f = detectFunctions(contract?.source_code || '');
  add('Mint capability', f.mint ? 'warn' : (verified ? 'pass' : 'unknown'), f.mint ? 'Mint-related code was detected. Confirm access controls and supply limits.' : verified ? 'No obvious mint function was detected in the verified source.' : 'Unavailable without verified source.', 18);
  add('Blacklist controls', f.blacklist ? 'risk' : (verified ? 'pass' : 'unknown'), f.blacklist ? 'Blacklist or blocklist logic was detected and may restrict transfers.' : verified ? 'No obvious blacklist logic was detected.' : 'Unavailable without verified source.', 22);
  add('Pause controls', f.pause ? 'warn' : (verified ? 'pass' : 'unknown'), f.pause ? 'Pause functionality may allow transfers to be stopped.' : verified ? 'No obvious pause logic was detected.' : 'Unavailable without verified source.', 14);
  add('Upgradeable / proxy', (contract?.proxy_type || f.upgradeable) ? 'warn' : (verified ? 'pass' : 'unknown'), (contract?.proxy_type || f.upgradeable) ? 'The contract appears upgradeable or proxy-based; logic may change.' : verified ? 'No obvious proxy pattern was detected.' : 'Proxy status could not be confirmed.', 16);
  add('Owner privileges', f.ownership ? 'warn' : (verified ? 'pass' : 'unknown'), f.ownership ? 'Owner-controlled functions are present. Review owner address and permissions.' : verified ? 'No obvious Ownable pattern was detected.' : 'Ownership controls could not be confirmed.', 12);
  add('Trading limits / fees', (f.fees || f.maxTx) ? 'warn' : (verified ? 'pass' : 'unknown'), (f.fees || f.maxTx) ? 'Fee, tax, max-wallet, or max-transaction logic was detected.' : verified ? 'No obvious tax or trading-limit code was detected.' : 'Unavailable without verified source.', 16);

  const liq = n(pair?.liquidity?.usd);
  add('Liquidity', liq == null ? 'unknown' : liq >= 100000 ? 'pass' : liq >= 20000 ? 'warn' : 'risk', liq == null ? 'No DEX liquidity data was found.' : `$${Math.round(liq).toLocaleString()} in reported pool liquidity.`, liq == null ? 0 : liq >= 100000 ? 0 : liq >= 20000 ? 12 : 28);

  const ageDays = pair?.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 86400000 : null;
  add('Pair age', ageDays == null ? 'unknown' : ageDays >= 30 ? 'pass' : ageDays >= 7 ? 'warn' : 'risk', ageDays == null ? 'Pair creation time is unavailable.' : `Primary pair is approximately ${Math.max(0, Math.floor(ageDays))} days old.`, ageDays == null ? 0 : ageDays >= 30 ? 0 : ageDays >= 7 ? 8 : 18);

  const holderItems = holders?.items || holders || [];
  const top = Array.isArray(holderItems) ? holderItems.slice(0, 10).map(h => n(h.percentage) || n(h.value_percentage)).filter(x => x != null) : [];
  const top10 = top.reduce((a, b) => a + b, 0);
  add('Holder concentration', !top.length ? 'unknown' : top10 <= 25 ? 'pass' : top10 <= 50 ? 'warn' : 'risk', !top.length ? 'Top-holder percentage data was unavailable.' : `Top visible holders control about ${top10.toFixed(1)}% of supply (exchange/pool wallets may be included).`, !top.length ? 0 : top10 <= 25 ? 0 : top10 <= 50 ? 14 : 30);

  const buys = n(pair?.txns?.h24?.buys) || 0;
  const sells = n(pair?.txns?.h24?.sells) || 0;
  add('Market activity', buys + sells === 0 ? 'unknown' : 'pass', buys + sells === 0 ? 'No 24-hour trade count was found.' : `${buys.toLocaleString()} buys and ${sells.toLocaleString()} sells reported over 24 hours.`, 0);

  score = Math.max(0, Math.min(100, score));
  const verdict = score >= 85 ? 'Lower observable risk' : score >= 70 ? 'Caution' : score >= 50 ? 'High caution' : 'Very high risk';
  const confidence = checks.filter(c => c.status !== 'unknown').length / checks.length;
  return { score, verdict, confidence: Math.round(confidence * 100), checks, functions: f, disclaimer: 'Automated screening is not an audit or investment advice. Missing data lowers confidence; it does not prove safety.' };
}


function buildInsights({ report, pair, holders, contract, owner }) {
  const checks = report.checks || [];
  const risks = checks.filter(x => x.status === 'risk' || x.status === 'warn').sort((a,b)=>(b.impact||0)-(a.impact||0));
  const positives = checks.filter(x => x.status === 'pass');
  const visible = holders?.items || holders || [];
  const percentages = Array.isArray(visible) ? visible.map(h => n(h.percentage ?? h.value_percentage)).filter(x => x != null) : [];
  const top1 = percentages[0] || null;
  const top10 = percentages.slice(0,10).reduce((a,b)=>a+b,0);
  const liquidity = n(pair?.liquidity?.usd);
  const ageDays = pair?.pairCreatedAt ? Math.max(0, Math.floor((Date.now()-pair.pairCreatedAt)/86400000)) : null;
  const beginner = report.confidence < 55
    ? `HoodIQ found only ${report.confidence}% of the data it normally checks, so the ${report.score}/100 score is preliminary. ${risks[0] ? risks[0].detail : 'Review the evidence links before interacting.'}`
    : `This token scored ${report.score}/100 (${report.verdict}). ${positives[0] ? positives[0].detail : ''} ${risks[0] ? `The main concern is: ${risks[0].detail}` : 'No major warning was detected in the available checks.'}`;
  return {
    beginner,
    risks: risks.length ? risks.slice(0,4).map(x => `${x.label}: ${x.detail}`) : ['No major warning was detected in the available evidence. This does not guarantee safety.'],
    opportunities: positives.length ? positives.slice(0,5).map(x => `${x.label}: ${x.detail}`) : ['No strong positive signal could be confirmed from the available data.'],
    whales: percentages.length ? `The largest visible holder controls about ${top1.toFixed(2)}%, while the top ten visible holders control about ${top10.toFixed(2)}%. Pool, bridge, burn, and exchange wallets may be included, so use Bubblemaps and Blockscout to identify them.` : 'Holder percentages were unavailable, so whale concentration could not be measured.',
    context: { liquidity, ageDays, ownerExposed: !!owner, verified: !!(contract?.is_verified || contract?.source_code) }
  };
}


function robinhoodPair(p) {
  const chain = String(p?.chainId || '').toLowerCase();
  return chain === '4663' || chain.includes('robinhood');
}

function marketMetrics(pair) {
  const change = n(pair?.priceChange?.h24) || 0;
  const volume = n(pair?.volume?.h24) || 0;
  const liquidity = n(pair?.liquidity?.usd) || 0;
  const buys = n(pair?.txns?.h24?.buys) || 0;
  const sells = n(pair?.txns?.h24?.sells) || 0;
  const activity = buys + sells;
  const ageHours = pair?.pairCreatedAt ? Math.max(0, (Date.now() - pair.pairCreatedAt) / 3600000) : null;
  const hotScore = Math.max(0, Math.min(100, Math.round(
    Math.log10(volume + 1) * 11 + Math.log10(liquidity + 1) * 8 + Math.log10(activity + 1) * 9 + Math.max(-20, Math.min(30, change))
  )));
  const reasons = [];
  if (volume >= 100000) reasons.push('high 24h volume');
  if (activity >= 250) reasons.push('heavy trading activity');
  if (change >= 20) reasons.push('strong price momentum');
  if (liquidity >= 100000) reasons.push('deep liquidity');
  if (ageHours != null && ageHours <= 24) reasons.push('new launch');
  if (buys > sells * 1.4 && buys >= 10) reasons.push('buy pressure');
  return { hotScore, reasons: reasons.length ? reasons : ['limited public momentum data'], ageHours, buys, sells, buySellRatio: sells ? buys / sells : buys ? null : 0 };
}

async function searchPairs(query) {
  const data = await getJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`);
  return (data.pairs || []).sort((a, b) => (n(b.liquidity?.usd) || 0) - (n(a.liquidity?.usd) || 0));
}

async function marketBoard(query = 'Robinhood') {
  const terms = [...new Set([query, 'Robinhood Chain', 'HOOD', 'Robinhood'])].slice(0, 4);
  const results = await Promise.all(terms.map(q => safeGet(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`)));
  const map = new Map();
  for (const data of results) for (const pair of (data?.pairs || [])) {
    if (!robinhoodPair(pair)) continue;
    const key = String(pair.pairAddress || `${pair.baseToken?.address}-${pair.quoteToken?.address}`).toLowerCase();
    const prior = map.get(key);
    if (!prior || (n(pair.liquidity?.usd) || 0) > (n(prior.liquidity?.usd) || 0)) map.set(key, pair);
  }
  return [...map.values()].map(pair => ({ ...pair, hoodiq: marketMetrics(pair) })).slice(0, 100);
}


async function dexPairByPairAddress(chainId, pairAddress) {
  const data = await getJson(`https://api.dexscreener.com/latest/dex/pairs/${encodeURIComponent(chainId)}/${encodeURIComponent(pairAddress)}`);
  return (data.pairs || [])[0] || null;
}

function genericPairScan(pair) {
  if (!pair) throw new Error('DexScreener did not return that pair.');
  const address = pair.baseToken?.address || pair.quoteToken?.address || '';
  const chartEmbed = pair.pairAddress && pair.chainId
    ? `https://dexscreener.com/${encodeURIComponent(pair.chainId)}/${encodeURIComponent(pair.pairAddress)}?embed=1&theme=dark&trades=1&info=1`
    : null;
  return {
    address,
    token: { name: pair.baseToken?.name, symbol: pair.baseToken?.symbol },
    contract: null, holders: null, transfers: null, pair, owner: null, cluster: { available: false, reason: 'Wallet clustering is not available for this chain.' },
    honeypot: { status: 'unknown', reason: 'DexScreener may show third-party security information in its page, but its public pair API does not expose a verified honeypot result.' },
    report: { score: null, verdict: 'Market data only', confidence: 0, functions: {}, checks: [
      { label: 'DexScreener market', status: 'pass', detail: `Live pair data found on ${pair.chainId || 'an indexed chain'}.` },
      { label: 'HoodIQ contract scan', status: 'unknown', detail: 'Deep contract checks are currently available only for Robinhood Chain.' }
    ] },
    insights: { beginner: 'DexScreener chart and market data are available. HoodIQ has not assigned a safety score because this chain is outside the current deep-scanning integration.', risks: ['Honeypot and privileged-contract behavior are not verified by HoodIQ for this chain.'], opportunities: ['Live liquidity, volume, transaction, and price data are available from DexScreener.'] },
    bubblemaps: { supported: false, partnerConfigured: false, embed: null, app: 'https://v2.bubblemaps.io/' },
    sources: { explorer: pair.url || '#', chart: pair.url || null, chartEmbed, dexscreenerSecurity: pair.url || null },
    scanMode: 'dexscreener-market'
  };
}

async function dexPair(address) {
  const attempts = [
    `https://api.dexscreener.com/token-pairs/v1/robinhood/${address}`,
    `https://api.dexscreener.com/token-pairs/v1/robinhoodchain/${address}`,
    `https://api.dexscreener.com/latest/dex/search?q=${address}`
  ];
  for (const url of attempts) {
    const data = await safeGet(url);
    const pairs = Array.isArray(data) ? data : data?.pairs;
    const pair = selectPair(pairs, address);
    if (pair) return pair;
  }
  return null;
}

async function scan(address) {
  const encodedAddress = encodeURIComponent(address);
  const [token, contract, holders, transfers, pair, code, ownerWord, honeypot, cluster] = await Promise.all([
    safeGet(`${BLOCKSCOUT}/api/v2/tokens/${encodedAddress}`),
    safeGet(`${BLOCKSCOUT}/api/v2/smart-contracts/${encodedAddress}`),
    safeGet(`${BLOCKSCOUT}/api/v2/tokens/${encodedAddress}/holders`),
    safeGet(`${BLOCKSCOUT}/api/v2/tokens/${encodedAddress}/transfers`),
    dexPair(address),
    rpc('eth_getCode', [address, 'latest']).catch(() => null),
    ethCall(address, '0x8da5cb5b'),
    honeypotCheck(address),
    clusterCheck(address)
  ]);
  if (!token && (!code || code === '0x')) throw new Error('No token contract was found at this address on Robinhood Chain.');
  const owner = decodeAddressWord(ownerWord);
  const chartEmbed = pair?.pairAddress && pair?.chainId
    ? `https://dexscreener.com/${encodeURIComponent(pair.chainId)}/${encodeURIComponent(pair.pairAddress)}?embed=1&theme=dark&trades=1&info=1`
    : null;
  return {
    address, token, contract, holders, transfers, pair, owner, honeypot, cluster,
    report: scoreReport({ token, pair, contract, holders }),
    insights: buildInsights({ report: scoreReport({ token, pair, contract, holders }), pair, holders, contract, owner }),
    bubblemaps: { supported: true, partnerConfigured: !!BUBBLEMAPS_PARTNER_ID, embed: BUBBLEMAPS_PARTNER_ID ? `https://iframe.bubblemaps.io/map?chain=robinhood&address=${encodeURIComponent(address)}&partnerId=${encodeURIComponent(BUBBLEMAPS_PARTNER_ID)}` : null, app: `https://v2.bubblemaps.io/robinhood` },
    sources: { explorer: `${BLOCKSCOUT}/token/${address}`, chart: pair?.url || null, chartEmbed }
  };
}

async function api(req, res, url) {
  if (url.pathname === '/api/health') return json(res, 200, { ok: true, app: 'HoodIQ', version: '2.3.0', chainId: 4663, bubblemapsPartnerConfigured: !!BUBBLEMAPS_PARTNER_ID, honeypotProviderConfigured: !!HONEYPOT_API_URL, clusterProviderConfigured: !!BUBBLEMAPS_CLUSTER_API_URL });
  if (url.pathname === '/api/scan') {
    const address = normalizeAddress(url.searchParams.get('address'));
    if (!address) return json(res, 400, { error: 'Enter a valid 0x token contract address.' });
    try { return json(res, 200, await scan(address)); }
    catch (e) { return json(res, 502, { error: e.message || 'Unable to scan token.' }); }
  }
  if (url.pathname === '/api/pair') {
    const chainId = String(url.searchParams.get('chainId') || '').trim();
    const pairAddress = String(url.searchParams.get('pairAddress') || '').trim();
    if (!chainId || !pairAddress) return json(res, 400, { error: 'chainId and pairAddress are required.' });
    try {
      const pair = await dexPairByPairAddress(chainId, pairAddress);
      if (!pair) return json(res, 404, { error: 'DexScreener pair not found.' });
      if (robinhoodPair(pair)) {
        const tokenAddress = pair.baseToken?.address || pair.quoteToken?.address;
        if (normalizeAddress(tokenAddress)) return json(res, 200, await scan(tokenAddress));
      }
      return json(res, 200, genericPairScan(pair));
    } catch (e) { return json(res, 502, { error: e.message || 'Unable to load DexScreener pair.' }); }
  }
  if (url.pathname === '/api/search') {
    const q = String(url.searchParams.get('q') || '').trim();
    if (!q) return json(res, 200, { pairs: [] });
    try { return json(res, 200, { pairs: (await searchPairs(q)).slice(0, 30) }); }
    catch (e) { return json(res, 502, { error: 'Search provider is temporarily unavailable.' }); }
  }
  if (url.pathname === '/api/markets') {
    const q = String(url.searchParams.get('q') || 'Robinhood').trim();
    try {
      const pairs = await marketBoard(q);
      return json(res, 200, { pairs, generatedAt: new Date().toISOString(), source: 'DexScreener public API' });
    } catch (e) { return json(res, 502, { error: 'Live market board is temporarily unavailable.' }); }
  }
  return false;
}

function serve(req, res, url) {
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(PUBLIC, file);
  if (!full.startsWith(PUBLIC)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(full, (err, stat) => {
    const target = !err && stat.isFile() ? full : path.join(PUBLIC, 'index.html');
    fs.readFile(target, (e, data) => {
      if (e) { res.writeHead(404); return res.end('Not found'); }
      const ext = path.extname(target);
      const types = { '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'application/javascript; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon' };
      res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream' });
      res.end(data);
    });
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    const handled = await api(req, res, url);
    if (handled === false) json(res, 404, { error: 'Not found' });
  } else serve(req, res, url);
}).listen(PORT, HOST, () => console.log(`HoodIQ running at http://${HOST}:${PORT}`));
