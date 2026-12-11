// Final demo video renderer: ElevenLabs voice (via the manager's cached helper), timed highlights, burned-in captions.
// Narration lives in final/script.json (single source). Visuals live in final/scenes.final.json (same scene ids).
//
//   node final.mjs --dry  out.mp4   silent placeholder audio, NO ElevenLabs characters spent. Tests the whole visual flow.
//   node final.mjs --real out.mp4   synthesizes every clip ONCE (cached by text, so re-renders with unchanged text are free).
//
// The ElevenLabs key is read by the helper from ~/manager/secrets and is never printed or logged here.
import { chromium } from '/home/ubuntu/manager/video/node_modules/playwright-core/index.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2];
const outPath = process.argv[3];
if (!['--dry', '--real'].includes(mode) || !outPath) { console.error('usage: node final.mjs --dry|--real out.mp4'); process.exit(2); }
const script = JSON.parse(readFileSync(join(HERE, '../final/script.json'), 'utf8'));
const visuals = JSON.parse(readFileSync(join(HERE, '../final/scenes.final.json'), 'utf8'));
const textOf = Object.fromEntries(script.scenes.map((s) => [s.id, s.text]));
const scenes = visuals.scenes.map((v) => { if (!textOf[v.id]) throw new Error('no narration for scene ' + v.id); return { ...v, narration: textOf[v.id] }; });
for (const id of Object.keys(textOf)) if (!scenes.find((s) => s.id === id)) throw new Error('narration without a scene: ' + id);
const totalChars = scenes.reduce((a, s) => a + s.narration.length, 0);
const BUDGET = 2300;
if (totalChars > BUDGET) { console.error(`narration is ${totalChars} characters, over the ${BUDGET} budget`); process.exit(2); }
console.log(`mode ${mode}, ${scenes.length} scenes, ${totalChars} characters of narration (budget ${BUDGET})`);

const work = resolve(`/tmp/video-final-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vp = { width: 1280, height: 800 };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const dur = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());

// ------------------------------------------------------------------ real numbers for the hook (from the capture the arena replays)
const CAP = '/home/ubuntu/preflight-circuit-breaker/fixtures/captured/';
const capFile = readdirSync(CAP).find((x) => x.startsWith('ghost-XAUT'));
const cap = JSON.parse(readFileSync(CAP + capFile, 'utf8'));
const pools = cap.coingecko[Object.keys(cap.coingecko).find((x) => x.endsWith('/pools'))].body.data;
const tvl = pools.reduce((a, p) => a + Number(p.attributes.reserve_in_usd), 0);
const tx24 = pools.reduce((a, p) => a + Number(p.attributes.transactions.h24.buys) + Number(p.attributes.transactions.h24.sells), 0);
const traders = Math.max(...pools.map((p) => Number(p.attributes.transactions.h24.unique_traders ?? 0)));
const noRoute = Object.values(cap.jupiter_exit ?? {}).every((e) => e.no_route);
if (!noRoute) throw new Error('the XAUT capture no longer shows "no route to sell"; the hook would be false');
const NUM = { tvl: '$' + Math.round(tvl).toLocaleString('en-US'), trades: tx24, traders, at: cap.captured_at_utc.replace('T', ' ').slice(0, 16) + ' UTC', pool: pools[0].attributes.name };
console.log('hook numbers from', capFile, JSON.stringify(NUM));

const CSS = `*{box-sizing:border-box}body{margin:0;background:#0b0f19;color:#e6edf7;font-family:Inter,"DejaVu Sans",system-ui,sans-serif}.wrap{padding:56px 72px}.pre{font-family:ui-monospace,Menlo,"DejaVu Sans Mono",monospace;white-space:pre-wrap;overflow-wrap:break-word}mark{background:#ffd54a;color:#111;padding:0 3px;border-radius:3px}`;
const page_ = (body, extra = '') => `<!doctype html><meta charset=utf-8><style>${CSS}${extra}</style>${body}`;

/** Three big facts that appear one by one, timed to the narration (by share of its characters). */
function hookHtml(audioSec, text) {
  const parts = text.split(/(?<=[.])\s+/);
  const total = text.length;
  let acc = 0;
  const t = parts.map((p) => { const at = (acc / total) * audioSec; acc += p.length + 1; return Math.max(0, at - 0.1).toFixed(2); });
  return page_(`
  <div style="height:100vh;display:flex;flex-direction:column;justify-content:center;padding:0 90px;gap:34px">
    <div class=f style="animation-delay:${t[0]}s"><div class=big style="color:#7ee0a1">${esc(NUM.tvl)}</div><div class=lab>advertised liquidity on CoinGecko</div></div>
    <div class=f style="animation-delay:${t[1]}s"><div class=big>${NUM.trades} trades</div><div class=lab>in 24 hours, from ${NUM.traders} traders</div></div>
    <div class=f style="animation-delay:${t[2]}s"><div class=big style="color:#ff6b6b">0 routes to sell</div><div class=lab>Jupiter finds no way to turn it back into USDC</div></div>
    <div style="position:absolute;left:90px;top:38px;font-size:20px;color:#7a879e">A real token (${esc(NUM.pool)}), captured ${esc(NUM.at)}.</div>
  </div>`, `.f{opacity:0;transform:translateY(14px);animation:in .5s ease-out forwards}.big{font-size:104px;font-weight:800;line-height:1.05;letter-spacing:-1px}.lab{font-size:30px;color:#aeb9cc;margin-top:4px}@keyframes in{to{opacity:1;transform:none}}`);
}
const closeHtml = page_(`
  <div style="height:100vh;display:flex;flex-direction:column;justify-content:center;padding:0 90px;gap:22px">
    <div style="font-size:30px;color:#7ee0a1">Try it now. No wallet, no login.</div>
    <div style="font-size:50px;font-weight:800;line-height:1.1;white-space:nowrap">preflight.100-49-174-38.sslip.io</div>
    <div style="font-size:38px;color:#e6edf7">github.com/Rachasumanth/preflight-circuit-breaker</div>
    <div style="font-size:20px;color:#aeb9cc;margin-top:18px;line-height:1.5">Pre-Flight Circuit Breaker &middot; a key-holding guardrail for AI agents on Solana<br>Market data provided by CoinGecko. On-chain data provided by GeckoTerminal.<br>Powered by CoinGecko API.<br>Settlement is a devnet demo transfer carrying the evidence hash. No tokens change hands.</div>
  </div>`);
writeFileSync(join(work, 'close.html'), closeHtml);

const termHtml = (file) => {
  const raw = readFileSync(file, 'utf8').split('\n');
  const head = raw.filter((l) => l.startsWith('#')).map((l) => `<div style="color:#7a879e">${esc(l)}</div>`).join('');
  const body = raw.filter((l) => !l.startsWith('#')).join('\n').trim();
  const html = esc(body.replace(/\*\*/g, '')).replace(/(not safe to trade|VETO_TOXIC|DORMANT_POOL|NO_EXIT_ROUTE|You could buy it but not leave\.|approved at \$1,000)/g, '<mark>$1</mark>').replace(/\[tool\] (@preflight\/preflight_check)/g, '<span style="color:#7ee0a1">[tool] $1</span>');
  return page_(`<div class=wrap style="padding:36px 56px"><div style="font-size:22px;margin-bottom:10px;color:#7ee0a1">An AI agent (kiro-cli) calling the Pre-Flight MCP server &middot; recorded session</div><div class=pre style="font-size:15px">${head}</div><div class=pre style="font-size:20px;line-height:1.5;margin-top:14px">${html}</div></div>`);
};
async function txPage(sig) {
  const r = await (await fetch('https://api.devnet.solana.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sig, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }] }) })).json();
  const t = r.result;
  const view = { signature: sig, cluster: 'devnet', slot: t.slot, blockTime: new Date(t.blockTime * 1000).toISOString(), err: t.meta.err, fee_lamports: t.meta.fee, signer: t.transaction.message.accountKeys[0].pubkey, instructions: t.transaction.message.instructions.map((i) => ({ program: i.program, parsed: i.parsed })) };
  const json = esc(JSON.stringify(view, null, 2)).replace(/(&quot;pfcb:v1:[0-9a-f]{64}&quot;|"pfcb:v1:[0-9a-f]{64}")/g, '<mark>$1</mark>').replace(/(&quot;err&quot;: null|"err": null)/g, '<mark>$1</mark>');
  return page_(`<div class=wrap style="padding:36px 56px"><div style="font-size:26px;color:#7ee0a1;margin-bottom:6px">The settlement, read live from the public Solana devnet RPC</div><div style="font-size:18px;color:#7a879e;margin-bottom:16px">getTransaction on api.devnet.solana.com. One atomic transaction, two instructions: the evidence-hash Memo and the demo transfer.</div><div class=pre style="font-size:21px;line-height:1.45">${json}</div></div>`);
}

// ------------------------------------------------------------------ 1. voice (or silence)
let synth = null;
if (mode === '--real') ({ synth } = await import('/home/ubuntu/manager/video/tts-elevenlabs.mjs'));
const VOICES = mode === '--real' ? (await import('/home/ubuntu/manager/video/tts-elevenlabs.mjs')).VOICES : {};
for (let i = 0; i < scenes.length; i++) {
  const s = scenes[i];
  const f = join(work, `n${i}.mp3`);
  if (mode === '--dry') {
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', String(s.narration.length / 14.2), '-q:a', '9', f]);
  } else {
    try {
      await synth(s.narration, f, { voice: VOICES[script.voice] });
    } catch (e) {
      const m = /ElevenLabs (\d+)/.exec(String(e.message));
      console.error(`TTS FAILED on scene "${s.id}": ${String(e.message).slice(0, 160)}`);
      if (m && ['401', '402', '429'].includes(m[1])) console.error('QUOTA/AUTH problem. Stopping, as instructed. Nothing else was synthesized.');
      process.exit(3);
    }
  }
  s.audio = f; s.audioSec = dur(f);
}
console.log(`narration ${scenes.reduce((a, s) => a + s.audioSec, 0).toFixed(1)}s across ${scenes.length} scenes${mode === '--dry' ? ' (ESTIMATED, silent)' : ''}`);
for (const u of visuals.warmup || []) { try { await fetch(u, { signal: AbortSignal.timeout(90000) }); } catch {} }
writeFileSync(join(work, 'hook.html'), hookHtml(scenes[0].audioSec, scenes[0].narration));

// ------------------------------------------------------------------ 2. record
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-first-run', '--hide-scrollbars', '--allow-file-access-from-files'] });
const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 1, recordVideo: { dir: work, size: vp }, colorScheme: 'dark' });
const page = await ctx.newPage();
const t0 = Date.now();
const MARK = (sel, needle, isRe) => `(()=>{const root=document.querySelector(${JSON.stringify(sel)});if(!root)return false;const w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);const re=${isRe ? `new RegExp(${JSON.stringify(needle)})` : 'null'};let n;while((n=w.nextNode())){const t=n.nodeValue;let i=-1,len=0;if(re){const m=re.exec(t);if(m){i=m.index;len=m[0].length}}else{i=t.indexOf(${JSON.stringify(needle)});len=${JSON.stringify(needle)}.length}if(i>=0){const r=document.createRange();r.setStart(n,i);r.setEnd(n,i+len);const k=document.createElement('mark');k.style.cssText='background:#ffd54a;color:#111;padding:0 3px;border-radius:3px;font-weight:700';r.surroundContents(k);k.scrollIntoView({block:'center'});return true}}return false})()`;
let lastSig = null;
const warnings = [];
const SITE = 'https://preflight.100-49-174-38.sslip.io/';
for (const s of scenes) {
  if (s.page === 'hook') await page.goto('file://' + join(work, 'hook.html'));
  else if (s.page === 'close') await page.goto('file://' + join(work, 'close.html'));
  else if (s.goto) await page.goto(s.goto === 'SITE' ? SITE : s.goto, { waitUntil: 'networkidle', timeout: 90000 }).catch(() => {});
  s.start = (Date.now() - t0) / 1000;
  for (const a of s.actions || []) {
    if (a.at !== undefined) { const d = (s.start + a.at * s.audioSec) * 1000 - (Date.now() - t0); if (d > 0) await page.waitForTimeout(d); }
    const to = a.timeout || 20000;
    try {
      if (a.click) await page.locator(a.click).first().click({ timeout: to });
      if (a.type) await page.locator(a.type[0]).first().pressSequentially(a.type[1], { delay: a.type[2] ?? 35 });
      if (a.fill) await page.locator(a.fill[0]).first().fill(a.fill[1], { timeout: to });
      if (a.waitFor) await page.locator(a.waitFor).first().waitFor({ timeout: a.timeout || 60000 });
      if (a.scroll) await page.mouse.wheel(0, a.scroll);
      if (a.scrollTop) await page.evaluate(() => window.scrollTo(0, 0));
      if (a.center) await page.locator(a.center).first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
      if (a.zoom) await page.evaluate((z) => (document.body.style.zoom = String(z)), a.zoom);
      if (a.mark) { if (!(await page.evaluate(MARK(a.mark[0], a.mark[1], false)))) warnings.push(`mark not found in ${s.id}: ${JSON.stringify(a.mark)}`); }
      if (a.markRe) { if (!(await page.evaluate(MARK(a.markRe[0], a.markRe[1], true)))) warnings.push(`markRe not found in ${s.id}: ${JSON.stringify(a.markRe)}`); }
      if (a.requireLlm) { const t = await page.locator('#feed').first().innerText(); if (!/planner: llm/.test(t)) warnings.push(`scene ${s.id}: the run was NOT driven by the LLM (scripted fallback). Re-render this scene.`); }
      if (a.txPage) { const href = await page.locator('#feed .ev.settle a').first().getAttribute('href'); lastSig = /tx\/([1-9A-HJ-NP-Za-km-z]+)/.exec(href)[1]; writeFileSync(join(work, 'tx.html'), await txPage(lastSig)); await page.goto('file://' + join(work, 'tx.html')); }
      if (a.evidenceTx) { await page.locator('#evForm input').first().fill(lastSig, { timeout: to }); await page.locator('#evForm button').first().click({ timeout: to }); }
      if (a.terminal) { writeFileSync(join(work, 'term.html'), termHtml(a.terminal)); await page.goto('file://' + join(work, 'term.html')); }
      if (a.wait) await page.waitForTimeout(a.wait);
    } catch (e) { warnings.push(`action failed in ${s.id}: ${JSON.stringify(a).slice(0, 90)} :: ${String(e).slice(0, 100)}`); }
  }
  const hold = Math.max(s.audioSec + 0.5, s.minSeconds || 0) * 1000 - (Date.now() - t0 - s.start * 1000);
  if (hold > 0) await page.waitForTimeout(hold);
}
const end = (Date.now() - t0) / 1000;
await ctx.close(); await browser.close();
const webm = readdirSync(work).find((f) => f.endsWith('.webm'));

// ------------------------------------------------------------------ 3. captions (ASS): big, bottom third, timed by share of each scene's characters
const lead = Math.max(0, scenes[0].start - 0.3);
const ts = (t) => { t = Math.max(0, t); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = (t % 60).toFixed(2).padStart(5, '0'); return `${h}:${String(m).padStart(2, '0')}:${sec}`; };
let ass = `[Script Info]\nScriptType: v4.00+\nPlayResX: 1280\nPlayResY: 800\nWrapStyle: 0\n\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\nStyle: Cap,DejaVu Sans,34,&H00FFFFFF,&H00FFFFFF,&H00000000,&HA0000000,1,0,0,0,100,100,0,0,3,10,0,2,110,110,34,1\n\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n`;
for (const s of scenes) {
  const sents = s.narration.split(/(?<=[.!?])\s+/).filter(Boolean);
  const total = sents.reduce((a, x) => a + x.length, 0);
  let acc = 0;
  const t0s = s.start - lead;
  for (const x of sents) {
    const a = t0s + (acc / total) * s.audioSec; acc += x.length;
    const b = t0s + (acc / total) * s.audioSec;
    ass += `Dialogue: 0,${ts(a)},${ts(b - 0.02)},Cap,,0,0,0,,${x.replace(/[{}\\]/g, '')}\n`;
  }
}
writeFileSync(join(work, 'cap.ass'), ass);

// ------------------------------------------------------------------ 4. mux
const inputs = ['-ss', String(lead), '-i', join(work, webm)];
const filters = [];
scenes.forEach((s, i) => { inputs.push('-i', s.audio); const d = Math.round((s.start - lead) * 1000); filters.push(`[${i + 1}:a]adelay=${d}|${d}[a${i}]`); });
filters.push(`${scenes.map((_, i) => `[a${i}]`).join('')}amix=inputs=${scenes.length}:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[aout]`);
execFileSync('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', filters.join(';'), '-vf', `ass=${join(work, 'cap.ass')}`, '-map', '0:v', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-b:a', '160k', '-t', String(end - lead), outPath], { stdio: 'inherit' });
writeFileSync(outPath.replace(/\.mp4$/, '.timeline.json'), JSON.stringify(scenes.map((s) => ({ id: s.id, start: s.start - lead, audioSec: s.audioSec, chars: s.narration.length, narration: s.narration })), null, 2));
console.log(`wrote ${outPath} (${(end - lead).toFixed(1)}s)`);
if (warnings.length) { console.log('WARNINGS:'); for (const w of warnings) console.log('  -', w); } else console.log('no warnings');
