import { canonicalize, sha256Hex, memoFor } from '/shared/canonical.js';

const $ = (s) => document.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v);
  }
  for (const k of kids.flat()) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}
const j = async (url, init) => {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.message || body.error || r.statusText), { status: r.status, body });
  return body;
};
const short = (s, n = 6) => (s && s.length > 2 * n + 3 ? `${s.slice(0, n)}...${s.slice(-n)}` : s);
const usd = (n) => (n === null || n === undefined ? 'n/a' : '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));

const state = { mode: 'live', scenario: null, cfg: null, health: null, running: false };

async function init() {
  const [health, cfg] = await Promise.all([j('/api/health'), j('/api/scenarios')]);
  state.health = health;
  state.cfg = cfg;
  const devnet = health.settlement_cluster === 'devnet';
  $('#clusterBadge').textContent = devnet ? 'DEVNET SETTLEMENT (demo transfer)' : 'MAINNET SETTLEMENT';
  $('#clusterBadge').classList.toggle('warn', devnet);
  $('#signer').textContent = health.signer ? `${health.signer}  (${health.signer_balance_sol ?? '?'} SOL)` : 'not configured';
  $('#settleKind').textContent = devnet
    ? 'Approved trades settle on Solana devnet: a signed transaction with the evidence-hash Memo and a demo transfer, atomically. Jupiter has no devnet liquidity, so there is no real swap on devnet.'
    : 'Approved trades settle as a real Jupiter swap with the evidence-hash Memo in the same transaction.';
  $('#llmInfo').textContent = health.llm ? `${health.llm.model} via ${health.llm.provider}` : 'not configured (scripted planner only)';
  if (!health.llm) $('#planner').value = 'scripted';
  $('#modeLive').onclick = () => setMode('live');
  $('#modeReplay').onclick = () => setMode('replay');
  $('#runBtn').onclick = run;
  setMode('live');
  loadRecent();
}

function setMode(m) {
  state.mode = m;
  state.scenario = null;
  $('#modeLive').classList.toggle('active', m === 'live');
  $('#modeReplay').classList.toggle('active', m === 'replay');
  $('#modeNote').textContent =
    m === 'live'
      ? 'LIVE DATA: market data is fetched now from CoinGecko and Jupiter (mainnet). Approved trades settle on Solana devnet as a demo transfer. Nothing is scripted; outcomes depend on the market this minute.'
      : 'CAPTURED REAL INCIDENT REPLAY: raw CoinGecko + Jupiter payloads recorded from real markets, replayed through the same engine and policy code. Each is labeled with its capture time.';
  const box = $('#scenarios');
  box.replaceChildren();
  // Replays are fixed demonstrations, so default them to the deterministic planner. Live runs default to the LLM agent.
  if (state.health?.llm) $('#planner').value = m === 'replay' ? 'scripted' : 'llm';
  const items = m === 'live' ? state.cfg.live : state.cfg.replay;
  if (!items.length) box.append(h('p', { class: 'muted' }, m === 'replay' ? 'No captured incidents are installed yet.' : 'No scenarios.'));
  for (const s of items) {
    const b = h('button', { class: 'sc', onclick: () => select(s.id, b) }, h('b', {}, s.title), h('span', {}, m === 'live' ? s.blurb : `Captured Real Snapshot - ${s.captured_at_utc}. Type: ${s.scenario}. Sizes: ${s.sizes.map((x) => '$' + x).join(', ')}`));
    box.append(b);
  }
  $('#runBtn').disabled = true;
}
function select(id, btn) {
  state.scenario = id;
  document.querySelectorAll('.sc').forEach((x) => x.classList.remove('sel'));
  btn.classList.add('sel');
  $('#runBtn').disabled = state.running;
}

async function run() {
  if (!state.scenario || state.running) return;
  state.running = true;
  $('#runBtn').disabled = true;
  $('#runMsg').textContent = 'starting...';
  const feed = $('#feed');
  feed.replaceChildren();
  try {
    const r = await j('/api/arena/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: state.mode, scenario: state.scenario, planner: $('#planner').value }) });
    $('#runMsg').textContent = `run ${short(r.run_id, 4)} (${r.planner})`;
    const es = new EventSource(`/api/arena/stream/${r.run_id}`);
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === 'stream_end') {
        es.close();
        state.running = false;
        $('#runBtn').disabled = false;
        $('#runMsg').textContent = 'done';
        loadRecent();
        return;
      }
      render(feed, e);
    };
    es.onerror = () => {
      es.close();
      state.running = false;
      $('#runBtn').disabled = false;
    };
  } catch (err) {
    state.running = false;
    $('#runBtn').disabled = false;
    $('#runMsg').textContent = err.message + (err.body?.retry_after_s ? ` (retry in ${err.body.retry_after_s}s)` : '');
  }
}

// Plain-language labels for the informational flags shown on a passing card.
const CAVEAT_LABEL = {
  ISSUER_AUTHORITY: 'issuer keeps mint/freeze authority (normal for tokenized stocks and listed bridged tokens)',
  AUTHORITY_UNKNOWN: 'mint/freeze authority not reported by CoinGecko',
  HONEYPOT_UNKNOWN: 'CoinGecko honeypot flag is unknown; the exit check tests selling',
  UNVERIFIABLE_REFERENCE: 'price reference is not independent',
  JUPITER_IMPACT_ABOVE_CEILING: "Jupiter's own impact estimate is above the ceiling",
  EXIT_NOT_RECORDED: 'captured before the exit check existed; no sell quote recorded',
  LISTED_CONCENTRATION: 'concentrated holders on an established, CoinGecko-listed coin: shown, not blocked',
  AUTHORITY_FROM_CHAIN: 'mint/freeze authority read from the mint account on Solana (CoinGecko did not report it)',
};
function gateRows(gates) {
  return gates.map((g) => {
    // ISSUER_AUTHORITY is already explained in the gate's own sentence; the other flags are shown here.
    const flags = (g.caveats || []).filter((c) => c !== 'ISSUER_AUTHORITY').map((c) => CAVEAT_LABEL[c] || c);
    return h(
      'div',
      { class: 'gate' },
      h('b', {}, g.gate),
      h('span', { class: g.status }, g.status),
      h('span', {}, g.evidence === 'weak' ? h('span', { class: 'weak', title: 'Not an independent reference. Shown for transparency; cannot veto.' }, 'WEAK EVIDENCE') : '', g.explanation, flags.length ? h('div', { class: 'flags' }, 'Notes: ' + flags.join('; ') + '.') : ''),
    );
  });
}
// Agent text arrives with light markdown; render it as plain text instead of showing stray asterisks and backticks.
const plain = (t) => String(t).replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');

// CoinGecko attribution guide: text credit near the data, GeckoTerminal for on-chain data, no endorsement claims.
const UTM = '?utm_source=preflight-circuit-breaker&utm_medium=referral';
function attribution() {
  return h('div', { class: 'attrib' }, 'Market data provided by ', h('a', { href: 'https://www.coingecko.com' + UTM, target: '_blank', rel: 'noopener' }, 'CoinGecko'), '. On-chain data provided by ', h('a', { href: 'https://www.geckoterminal.com' + UTM, target: '_blank', rel: 'noopener' }, 'GeckoTerminal'), '. Powered by ', h('a', { href: 'https://www.coingecko.com/en/api/' + UTM, target: '_blank', rel: 'noopener' }, 'CoinGecko API'), '.');
}

function verdictCard(o, intent) {
  const card = h('div', { class: `verdict ${o.verdict_kind}` });
  card.append(
    h('div', {}, h('span', { class: `pill ${o.verdict_kind}` }, o.verdict_kind), ` ${intent.symbol} ${usd(intent.usd_size)}`, o.verdict_kind === 'REFUSED_OVERSIZE' && o.safe_max_usd_size !== null ? `   safe_max_usd_size = ${usd(o.safe_max_usd_size)}` : ''),
    ...gateRows(o.gates),
    attribution(),
    h('div', { class: 'small', style: 'margin-top:6px' }, o.data_source.mode === 'replay' ? `Captured Real Snapshot - ${o.data_source.captured_at_utc}   ` : 'Live data   ', h('button', { class: 'link', onclick: () => loadEvidence(o.evidence_hash) }, 'Open evidence & verify')),
  );
  return card;
}

function render(feed, e) {
  let el = null;
  switch (e.type) {
    case 'start':
      el = h('div', { class: 'ev' }, h('b', {}, `${e.mode === 'live' ? '[LIVE DATA]' : '[CAPTURED REAL INCIDENT REPLAY]'} planner: ${e.planner}${e.model ? ' (' + e.model + ')' : ''}`), h('div', { class: 'small muted' }, e.brief));
      break;
    case 'agent_text':
      el = h('div', { class: 'ev agent' }, h('b', {}, 'Agent: '), plain(e.text));
      break;
    case 'tool_call':
      el = h('div', { class: 'ev tool' }, `tool ${e.name}(${JSON.stringify(e.args).slice(0, 200)})`);
      break;
    case 'tool_result':
      el = h('div', { class: 'ev tool' }, `-> ${e.summary}`);
      break;
    case 'verdict':
      el = h('div', { class: 'ev' }, verdictCard(e.outcome, e.intent));
      break;
    case 'replan':
      el = h('div', { class: 'ev replan' }, h('b', {}, 'Re-plan: '), `agent cut the order from ${usd(e.from_usd)} to ${usd(e.to_usd)}. ${e.reason}.`);
      break;
    case 'abort_token':
      el = h('div', { class: 'ev replan' }, h('b', {}, `Aborted ${e.symbol}: `), e.reason);
      break;
    case 'settlement':
      el = h('div', { class: 'ev settle' }, h('b', {}, `Settled ${e.symbol} ${usd(e.usd)} on ${e.cluster}: `), h('a', { href: e.explorer_url, target: '_blank', rel: 'noopener' }, short(e.signature, 8)), ' ', h('button', { class: 'link', onclick: () => loadEvidence(e.evidence_hash) }, 'verify memo'));
      break;
    case 'note':
      if (e.text) el = h('div', { class: 'ev' }, e.text);
      break;
    case 'done':
      el = h('div', { class: 'ev' }, h('b', {}, `Done. `), `approved ${e.trades_approved}, settled ${e.trades_settled}, vetoed ${e.vetoed}, refused ${e.refused}.`);
      break;
    case 'error':
      el = h('div', { class: 'ev' }, h('b', { style: 'color:var(--bad)' }, 'Error: '), e.message);
      break;
  }
  if (el) feed.append(el);
}

// ---------------------------------------------------------------- evidence + verification
async function loadEvidence(id) {
  const out = $('#evOut');
  out.replaceChildren(h('p', { class: 'muted' }, 'loading...'));
  $('#evOut').scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    const ev = await j(`/api/evidence/${encodeURIComponent(id)}`);
    const v = ev.bundle.verdict;
    const proof = h('div', { class: 'proof' }, h('div', { class: 'small muted' }, 'Not verified yet.'));
    const btn = h('button', { class: 'primary', onclick: () => verify(ev, proof, btn) }, 'Re-Hash & Verify Against Onchain Memo');
    out.replaceChildren(
      h('div', { class: 'verdict ' + v.kind }, h('span', { class: `pill ${v.kind}` }, v.kind), ` ${ev.bundle.agent_intent.claimed_symbol} ${usd(ev.bundle.agent_intent.usd_size)} - policy ${ev.bundle.policy_version} - ${ev.bundle.timestamp_utc}`, ...gateRows(v.gates), attribution()),
      h('p', { class: 'small' }, 'Evidence hash: ', h('span', { class: 'mono' }, ev.hash)),
      ev.tx_signature ? h('p', { class: 'small' }, `Settlement tx (${ev.cluster}): `, h('a', { href: ev.explorer_url, target: '_blank', rel: 'noopener' }, ev.tx_signature)) : h('p', { class: 'small muted' }, 'No transaction: this verdict did not settle (refusals and vetoes never reach the signer).'),
      btn,
      proof,
      h('details', {}, h('summary', {}, 'Full evidence bundle (raw CoinGecko + Jupiter payloads, canonical JSON)'), h('pre', {}, JSON.stringify(ev.bundle, null, 2))),
    );
  } catch (err) {
    out.replaceChildren(h('p', { style: 'color:var(--bad)' }, `Could not load evidence: ${err.message}`));
  }
}

async function verify(ev, proof, btn) {
  btn.disabled = true;
  proof.replaceChildren(h('div', { class: 'small muted' }, 'Re-hashing in your browser...'));
  const rows = [];
  try {
    // 1. Re-download the bundle fresh and canonicalize + hash it locally.
    const fresh = await j(`/api/evidence/${ev.hash}`);
    const canonical = canonicalize(fresh.bundle);
    const local = await sha256Hex(canonical);
    const memo = memoFor(local);
    rows.push(['Canonical JSON length', `${canonical.length} chars`]);
    rows.push(['SHA-256 (computed in this browser)', local]);
    rows.push(['Expected memo', memo]);
    const hashOk = local === ev.hash;
    rows.push(['Matches evidence id', hashOk ? 'YES' : 'NO']);
    let allOk = hashOk;
    if (ev.tx_signature) {
      const m = await j(`/api/tx/${ev.tx_signature}/memo?cluster=${ev.cluster}`);
      if (!m.found) {
        rows.push(['Onchain Memo', 'transaction not found on ' + ev.cluster]);
        allOk = false;
      } else {
        rows.push(['Onchain Memo (from Solana RPC)', m.memos.join(' | ') || '(none)']);
        const memoOk = m.memos.some((x) => x === memo);
        rows.push(['Memo equals expected, byte for byte', memoOk ? 'YES' : 'NO']);
        rows.push(['Same transaction also contains', (m.programs || []).join(', ')]);
        allOk = allOk && memoOk;
      }
    } else {
      rows.push(['Onchain Memo', 'no transaction for this verdict (not settled)']);
    }
    proof.replaceChildren(
      h('div', { class: allOk && ev.tx_signature ? 'ok' : allOk ? '' : 'bad' }, allOk ? (ev.tx_signature ? 'VERIFIED: bundle hash equals the onchain Memo.' : 'Bundle hash verified (no onchain memo to compare).') : 'MISMATCH: the evidence does not match.'),
      h('table', {}, ...rows.map(([k, v]) => h('tr', {}, h('th', {}, k), h('td', { class: 'mono' }, v)))),
    );
  } catch (err) {
    proof.replaceChildren(h('div', { class: 'bad' }, `Verification error: ${err.message}`));
  }
  btn.disabled = false;
}

// ---------------------------------------------------------------- autonomous runs feed
const ago = (iso) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? 'just now' : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
async function loadAuto() {
  try {
    const [st, rr] = await Promise.all([j('/api/auto/status'), j('/api/auto/runs?limit=8')]);
    const box = $('#autoRuns');
    if (!st.enabled) {
      $('#autoStatus').textContent = 'The autonomous watcher is not running on this server.';
      box.replaceChildren();
      return;
    }
    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    const spent = `${Number(st.spent_lamports).toLocaleString('en-US')} lamports`;
    $('#autoStatus').textContent = `An agent runs by itself every ${st.interval_min} minutes: it screens CoinGecko's trending and brand-new Solana pools, checks a few tokens with the Circuit Breaker, and settles approvals on devnet (orders capped at $${st.max_usd_per_trade}). Last run ${st.last_run_at ? ago(st.last_run_at) : 'not yet'}. Devnet spent by the watcher so far: ${spent} (cap ${(st.spend_cap_lamports / 1e9).toFixed(1)} SOL). ${plural(st.runs_24h, 'run')} and ${plural(st.settled_24h, 'settlement')} in the last 24 h.`;
    if (!rr.runs.length) return void box.replaceChildren(h('p', { class: 'muted small' }, 'No runs yet. The first one starts shortly after the server boots.'));
    box.replaceChildren(
      ...rr.runs.map((r) => {
        const llm = r.planner === 'llm';
        return h(
          'div',
          { class: 'autorun' },
          h('div', { class: 'small' }, h('b', {}, `${r.started_at.replace('T', ' ').slice(0, 16)} UTC`), `  (${ago(r.started_at)})  `, h('span', { class: llm ? 'tag-llm' : 'tag-script', title: llm ? 'Decided by the LLM' : 'The LLM was unavailable or rate limited; the scripted planner picked tokens. Verdicts are the same engine.' }, llm ? `LLM agent${r.model ? ' (' + r.model + ')' : ''}` : 'Scripted fallback, NOT LLM-driven'), `  status: ${r.status}`, r.error ? ` (${r.error})` : ''),
          r.trades.length
            ? h('table', {}, ...r.trades.map((t) => h('tr', {}, h('td', {}, t.symbol), h('td', {}, usd(t.usd_size)), h('td', {}, h('span', { class: `pill ${t.verdict}` }, t.verdict)), h('td', { class: 'small' }, (t.reasons || []).join(', ') || (t.caveats || []).length ? ((t.reasons || []).join(', ') || 'caveats: ' + t.caveats.join(', ')) : ''), h('td', { class: 'small' }, t.explorer_url ? h('a', { href: t.explorer_url, target: '_blank', rel: 'noopener' }, 'devnet tx') : t.settlement_note ? 'not settled' : ''), h('td', {}, h('button', { class: 'link', onclick: () => loadEvidence(t.evidence_hash) }, 'evidence')))))
            : h('div', { class: 'small muted' }, (r.notes || []).slice(-1)[0] || 'no trades'),
        );
      }),
    );
  } catch {
    /* the feed is optional; the arena keeps working */
  }
}

async function loadRecent() {
  try {
    const r = await j('/api/evidence?settled=1&limit=10');
    const box = $('#recent');
    if (!r.items.length) return void (box.textContent = 'No settled trades yet.');
    box.replaceChildren(h('table', {}, h('tr', {}, h('th', {}, 'time (UTC)'), h('th', {}, 'token'), h('th', {}, 'size'), h('th', {}, 'mode'), h('th', {}, 'tx'), h('th', {}, '')), ...r.items.map((i) => h('tr', {}, h('td', {}, i.created_at.replace('T', ' ').slice(0, 19)), h('td', {}, i.symbol), h('td', {}, usd(i.usd_size)), h('td', {}, i.mode === 'replay' ? 'replay data' : 'live data'), h('td', { class: 'mono' }, short(i.tx_signature, 6)), h('td', {}, h('button', { class: 'link', onclick: () => loadEvidence(i.hash) }, 'verify'))))));
  } catch {
    /* ignore */
  }
}

$('#evForm').addEventListener('submit', (e) => {
  e.preventDefault();
  loadEvidence(new FormData(e.target).get('id').trim());
});
$('#pfForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const out = $('#pfOut');
  out.replaceChildren(h('p', { class: 'muted' }, 'checking live data...'));
  try {
    const o = await j('/api/preflight', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mint: f.get('mint').trim(), symbol: f.get('symbol').trim(), usd_size: Number(f.get('usd')), rwa_id: f.get('rwa').trim() || undefined }) });
    out.replaceChildren(verdictCard(o, { symbol: f.get('symbol'), usd_size: Number(f.get('usd')) }));
  } catch (err) {
    out.replaceChildren(h('p', { style: 'color:var(--bad)' }, err.message));
  }
});

loadAuto();
setInterval(loadAuto, 60_000);
init().catch((e) => ($('#status').textContent = 'Failed to load: ' + e.message));
