// =====================================================================
//  Donjon à quatre en ligne dans de vrais navigateurs (quatre contextes Chromium séparés) : A ouvre son
//  salon, B, C et D le rejoignent (liste ou code) : tous dans la même salle d'armes, à quatre. C s'en va
//  dans la salle d'armes : elle repart à trois. On entre dans le donjon (l'hôte force la porte : ses
//  invités sont resynchronisés), puis D s'en va en pleine salle : les deux autres continuent avec l'hôte.
//
//  Même préparation que tools/browser-test.mjs (serveur sur 8137, Chromium headless sur 9333), puis :
//    node tools/quatre-test.mjs <dossier des captures>
// =====================================================================
import fs from 'fs';
import path from 'path';

const [, , outDir = '.'] = process.argv;
const PORT = 9333, GAME = 'http://localhost:8137';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];

// une page pilotée par le protocole DevTools
async function page(wsUrl, name) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') errors.push(`${name} EXCEPTION ` + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) errors.push(`${name} ${m.params.type.toUpperCase()} ` + m.params.args.map((a) => a.value ?? a.description).join(' '));
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !m.params.entry.url?.endsWith('favicon.ico')) errors.push(`${name} LOG ${m.params.entry.text} ${m.params.entry.url || ''}`);
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJs = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });   // les deux pages restent « au premier plan »
  let shotN = 0;
  const shot = async (label) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const f = path.join(outDir, `${name}-${String(++shotN).padStart(2, '0')}-${label}.png`);
    fs.writeFileSync(f, Buffer.from(r.result.data, 'base64'));
    console.log('CAPTURE', f);
  };
  const waitFor = async (expr, ms = 90000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evalJs(expr)) return true; await sleep(300); } return false; };
  const state = () => evalJs(`(() => { const G = window.__game, s = G.sim, n = G.net; return JSON.stringify({ phase: G.game.phase, mode: G.F.length && s.g.np, heros: s.f.filter((f) => f.team === 0).map((f) => f.kind + '/' + f.wpn),
    role: n.role, code: n.code, salon: n.hall, live: n.live, liste: n.halls.map((r) => r.code + ':' + r.kind), panneau: !document.getElementById('lobby').classList.contains('hidden'),
    msg: document.getElementById('lbMsg').textContent }); })()`);
  return { ws, send, evalJs, shot, waitFor, state };
}

const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
const browser = await page(version.webSocketDebuggerUrl, 'navigateur');
// deux contextes séparés : chacun son localStorage (son héros, son arme)
const mk = async (name, hero, wpn) => {
  const { result } = await browser.send('Target.createBrowserContext');
  const t = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: result.browserContextId });
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const p = await page(list.find((x) => x.id === t.result.targetId).webSocketDebuggerUrl, name);
  await p.send('Page.navigate', { url: GAME + '/' });
  await sleep(1500);
  await p.evalJs(`localStorage.setItem('spartiate-cfg', JSON.stringify({ game: 'dungeon', mode: 'solo', diff: '1', p1: '${hero}', p2: 'orc', w1: '${wpn}', arena: 'colisee' })); true`);
  await p.send('Page.navigate', { url: GAME + '/?dungeon&debug' });
  return p;
};
const A = await mk('A', 'soldier', 'gloves');
const B = await mk('B', 'knight', 'hammer');
const C = await mk('C', 'soldier', 'bow');
const D = await mk('D', 'soldier', 'tome');
const ALL = { A, B, C, D };
for (const [n, p] of Object.entries(ALL)) {
  console.log('CHARGE', n, await p.waitFor(`document.getElementById('loading').classList.contains('hidden') && window.__game?.game.phase === 'hub'`));
}
await sleep(2000);
await A.evalJs(`document.querySelector('#lbMine button[data-act="open"]').click(); true`);
console.log('SALON A', await A.waitFor(`window.__game.net.hall && window.__game.net.code.length === 4`, 10000));
const code = await A.evalJs('window.__game.net.code');
// B par la liste, C et D par le code
console.log('LISTE B', await B.waitFor(`window.__game.net.halls.some((r) => r.code === '${code}')`, 10000));
await B.waitFor(`!!document.querySelector('#lbList button[data-code="${code}"]')`, 10000);
await B.evalJs(`document.querySelector('#lbList button[data-code="${code}"]').click(); true`);
const together = (n) => `window.__game.net.live && window.__game.sim.g.np === ${n} && window.__game.game.phase === 'hub' && !!window.__game.rb`;
console.log('A DEUX', await A.waitFor(together(2), 15000), await B.waitFor(together(2), 15000));
for (const p of [C, D]) {
  await p.evalJs(`document.getElementById('lbCode').value = '${code}'; document.getElementById('lbJoin').click(); true`);
  await sleep(2500);
}
const four = await Promise.all(Object.values(ALL).map((p) => p.waitFor(together(4), 20000)));
console.log('A QUATRE', four.join(' '));
await sleep(3000);
const st = `(() => { const G = window.__game, s = G.sim, n = G.net; return JSON.stringify({ frame: s.g.frame, room: s.g.room, phase: s.g.phase, me: n.me, seat: n.seat, seats: n.seats, gone: n.gone, epoch: n.epoch,
  heros: s.heroes.map((f) => f.kind + '/' + f.wpn + (f.gone ? '/parti' : '')), liens: Object.values(n.links).map((l) => l.state), panneau: document.getElementById('lbMine').textContent,
  hud: [1, 2, 3, 4].map((k) => document.getElementById('n' + k).textContent), rb: G.rb && { rollbacks: G.rb.stats.rollbacks, stalls: G.rb.stats.stalls, desyncs: G.rb.stats.desyncs, resyncs: G.rb.stats.resyncs } }); })()`;
for (const [n, p] of Object.entries(ALL)) console.log('ETAT', n, await p.evalJs(st));
// D avance : tous doivent le voir bouger
await D.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 600, button: 'left', clickCount: 1 });
await D.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 600, button: 'left', clickCount: 1 });
await D.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyA', key: 'a', windowsVirtualKeyCode: 65 });
await sleep(1500);
await D.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyA', key: 'a', windowsVirtualKeyCode: 65 });
await sleep(2500);
// même empreinte d'état au dernier point de contrôle commun
const checks = async (list) => {
  const all = await Promise.all(list.map((p) => p.evalJs(`JSON.stringify([...window.__game.rb.checks.entries()])`)));
  const maps = all.map((j) => new Map(JSON.parse(j)));
  const common = [...maps[0].keys()].filter((k) => maps.every((m) => m.has(k)));
  const k = Math.max(...common);
  return `image ${k} : ` + (maps.every((m) => m.get(k) === maps[0].get(k)) ? 'IDENTIQUES' : 'DIFFERENTES ' + maps.map((m) => m.get(k)).join(','));
};
console.log('SYNCHRO A QUATRE', await checks(Object.values(ALL)));
console.log('D vu par A', await A.evalJs(`JSON.stringify(window.__game.sim.f[3].x.toFixed(2))`), 'par D', await D.evalJs(`JSON.stringify(window.__game.sim.f[3].x.toFixed(2))`));
for (const [n, p] of Object.entries(ALL)) await p.shot('a-quatre');

// C s'en va dans la salle d'armes : on recommence à trois
await C.send('Page.close');
delete ALL.C;
const three = await Promise.all(Object.values(ALL).map((p) => p.waitFor(together(3), 20000)));
console.log('A TROIS', three.join(' '));
await sleep(2500);
for (const [n, p] of Object.entries(ALL)) console.log('ETAT', n, await p.evalJs(st));
await A.shot('a-trois');

// l'hôte force la porte (ses invités se resynchronisent sur lui)
await A.evalJs(`(() => { const G = window.__game; for (const o of [G.sim, ...G.rb.snaps.values()]) { o.g.phase = 'exit'; o.g.t = 0.44; } return true; })()`);
const inRoom = `window.__game.sim.g.room === 1 && window.__game.sim.g.phase === 'fight'`;
console.log('SALLE 1', (await Promise.all(Object.values(ALL).map((p) => p.waitFor(inRoom, 30000)))).join(' '));
await sleep(3000);
for (const [n, p] of Object.entries(ALL)) console.log('ETAT', n, await p.evalJs(st));
console.log('SYNCHRO A TROIS', await checks(Object.values(ALL)));
await A.shot('salle-1'); await B.shot('salle-1');

// D s'en va en pleine salle : l'hôte renvoie l'état sans lui, A et B continuent
const f0 = await A.evalJs('window.__game.sim.g.frame');
await D.send('Page.close');
console.log('DEPART D', (await Promise.all([A, B].map((p) => p.waitFor(`window.__game.net.epoch === 1 && window.__game.sim.f[2].gone === 1`, 20000)))).join(' '));
await sleep(5000);
for (const [n, p] of [['A', A], ['B', B]]) console.log('ETAT', n, await p.evalJs(st));
console.log('AVANCE', f0, '->', await A.evalJs('window.__game.sim.g.frame'));
console.log('SYNCHRO A DEUX', await checks([A, B]));
await A.shot('d-parti'); await B.shot('d-parti');

console.log('ERREURS', errors.length);
for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
process.exit(0);
