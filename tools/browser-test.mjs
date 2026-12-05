// =====================================================================
//  Test du jeu dans un vrai navigateur (Chromium sans interface, piloté par le protocole DevTools) :
//  charge le donjon avec une arme, appuie sur des touches, fait des captures d'écran, relève l'état
//  de la simulation (via ?debug) et les erreurs de la console.
//
//  1. serveur du jeu :   python serveur.py 8137 --no-browser
//  2. Chromium :         "%LOCALAPPDATA%\ms-playwright\chromium-1217\chrome-win64\chrome.exe" --headless=new
//                        --remote-debugging-port=9333 --user-data-dir=<dossier temporaire> --window-size=1280,720
//                        --use-angle=swiftshader --enable-unsafe-swiftshader --no-first-run about:blank
//  3. node tools/browser-test.mjs <tome|staff|shop|sorcier|biomes|boss|gloves|objets> <dossier des captures>   (shop : le marchand d'armes ;
//     sorcier : l'étal des sorts, puis le Totem de vie et la Peau de pierre en salle 1 ;
//     objets : salle au trésor, fiche, ramassage, transformation, états des ennemis, fin de partie ;
//     carte : la carte des chemins (choix au clavier, consultation M), un événement, une élite, un trésor ;
//     biomes : une salle de chaque biome, boss compris ; boss : le colosse et l'outil de débogage F2 ;
//     gloves : les gants de boxe, gros plans du héros au repos, en garde, en frappe, puis en salle 1 ;
//     visee : tir à l'arc vers la souris (réticule), manette simulée (stick droit, menu de pause), réglage Visée)
//  compte / amis : avec un serveur relié à l'API de TEST (SPARTIATE_API=http://127.0.0.1:8125) ; amis : demande d'ami,
//     acceptation, classements Monde / Amis, salon d'un ami dans la salle d'armes, invitation reçue puis acceptée
//  Sortie : CHARGE true/false, lignes ETAT (combattants : [type, camp, état, PV]), ERREURS n + détail.
//  Le cache HTTP est désactivé (sinon un ancien game.js peut être servi).
// =====================================================================
import fs from 'fs';
import path from 'path';

const [, , scenario = 'tome', outDir = '.'] = process.argv;
const PORT = 9333, GAME = 'http://localhost:8137';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') errors.push('EXCEPTION ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) errors.push(m.params.type.toUpperCase() + ' ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push('LOG ' + m.params.entry.text + ' ' + (m.params.entry.url || ''));
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJs = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
const VK = { Digit1: 49, KeyM: 77, KeyQ: 81, KeyF: 70, Digit8: 56, Digit9: 57, KeyW: 87, KeyA: 65, KeyS: 83, KeyD: 68, KeyG: 71, KeyE: 69, Space: 32 };
const key = (type, code) => send('Input.dispatchKeyEvent', { type, code, key: code.replace('Key', '').toLowerCase(), windowsVirtualKeyCode: VK[code], nativeVirtualKeyCode: VK[code] });
const tap = async (code, ms = 80) => { await key('keyDown', code); await sleep(ms); await key('keyUp', code); };
const hold = async (codes, ms) => { for (const c of codes) await key('keyDown', c); await sleep(ms); for (const c of codes) await key('keyUp', c); };
let shotN = 0;
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const f = path.join(outDir, `${String(++shotN).padStart(2, '0')}-${name}.png`);
  fs.writeFileSync(f, Buffer.from(r.result.data, 'base64'));
  console.log('CAPTURE', f);
};
const waitFor = async (expr, ms = 90000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evalJs(expr)) return true; await sleep(300); } return false; };
// franchir la porte de la salle d'armes : la carte des chemins s'ouvre, touche 1 = première salle proposée
const passDoor = async (w = 'spartiate') => {
  await evalJs(`(() => { const g = ${w}.sim.g; g.phase = 'exit'; g.t = 0; return true; })()`);
  if (await waitFor(`${w}.sim.g.phase === 'map'`, 60000)) { await sleep(300); await tap('Digit1'); }
};

await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable'); await send('Network.enable'); await send('Network.setCacheDisabled', { cacheDisabled: true });
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: GAME + '/' });
await sleep(1500);
if (scenario === 'compte') {
  // comptes et défis : à lancer avec un serveur relié à une API de TEST (SPARTIATE_API=http://127.0.0.1:8125,
  // pile docker compose -p spartiate-test) pour ne pas créer de comptes dans la vraie base
  const pseudo = 'Testeur' + Math.floor(Math.random() * 1e5);
  const txt = (id) => evalJs(`document.getElementById('${id}').textContent`);
  await send('Page.navigate', { url: GAME + '/?debug' });
  console.log('MENU', await waitFor(`!document.getElementById('menu').classList.contains('hidden') && !document.getElementById('acctSec').classList.contains('hidden')`, 60000));
  await shot('menu-compte');
  await evalJs(`document.getElementById('acPseudo').value = '${pseudo}'; document.getElementById('acMdp').value = 'thermopyles'; document.getElementById('acNew').click(); true`);
  console.log('CONNECTE', await waitFor(`!document.getElementById('acctIn').classList.contains('hidden')`, 15000), await txt('acProfil'));
  await evalJs(`document.getElementById('acDefis').click(); true`);
  console.log('DEFIS', await waitFor(`document.querySelectorAll('#acDefisList .df').length > 0`, 15000), await evalJs(`document.querySelectorAll('#acDefisList .df').length`));
  await sleep(500); await shot('defis');
  // nouveau compte : seul le Gladiateur est jouable (l'Orc demandé est remplacé, sa statue est verrouillée)
  await evalJs(`(() => { __game.startDungeon({ mode: 'solo', p1: 'orc', w1: 'sword' }); return true; })()`);
  await waitFor(`__game.game.phase === 'hub'`, 30000);
  console.log('HEROS', await evalJs(`__game.sim.f[0].kind`), 'verrouillés :', await evalJs(`['human','orc','robot'].map((k) => k + '=' + !__game.sim.canPick(0, k)).join(' ')`));
  await sleep(2500);
  await shot('salle-armes-verrous');
  // un donjon de Gladiateur au glaive : 120 victimes, tombé en salle 1 → débloque le Mirmillon
  await passDoor('__game');
  console.log('SALLE 1', await waitFor(`__game.sim.g.room === 1 && __game.game.phase === 'fight'`, 60000));
  await evalJs(`(() => { const s = __game.sim, p = s.f[0], e = s.f.find((f) => f.team === 1); p.kills = 120; s.damage(e, p, 9999, 0, 0.3, p.x, 1, p.z); return p.state; })()`);
  console.log('FIN', await waitFor(`!document.getElementById('result').classList.contains('hidden') && document.getElementById('resDefis').textContent.length > 0`, 60000));
  console.log('ANNONCE', await txt('resDefis'));
  await sleep(800); await shot('fin-defis');
  await evalJs(`document.getElementById('menuBtn').click(); true`);
  await sleep(1500);
  await evalJs(`document.getElementById('acDefis').click(); true`);
  await waitFor(`document.querySelectorAll('#acDefisList .df.ok').length > 0`, 15000);
  console.log('PROFIL', await txt('acProfil'), '| défis réussis :', await evalJs(`[...document.querySelectorAll('#acDefisList .df.ok .dn')].map((e) => e.textContent).join(', ')`));
  await evalJs(`document.getElementById('acDefisList').scrollTop = 0; true`);
  await sleep(500); await shot('defis-apres');
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'amis') {
  // amis et classements : comme « compte », avec un serveur relié à l'API de TEST. Un second joueur (B) est
  // simulé depuis la page : comptes et requêtes par fetch, présence et salon par un WebSocket à lui.
  const n = Math.floor(Math.random() * 1e5), A = 'Achille' + n, B = 'Patrocle' + n;
  const txt = (id) => evalJs(`document.getElementById('${id}').textContent`);
  await send('Page.navigate', { url: GAME + '/?debug' });
  await waitFor(`!document.getElementById('menu').classList.contains('hidden') && !document.getElementById('acctSec').classList.contains('hidden')`, 60000);
  await evalJs(`document.getElementById('acPseudo').value = '${A}'; document.getElementById('acMdp').value = 'thermopyles'; document.getElementById('acNew').click(); true`);
  console.log('CONNECTE', await waitFor(`!document.getElementById('acctIn').classList.contains('hidden')`, 15000));
  // B : compte, une partie (salle 9), demande d'ami à A
  await evalJs(`(async () => {
    const post = (u, b, j) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(j ? { Authorization: 'Bearer ' + j } : {}) }, body: JSON.stringify(b) }).then((r) => r.json());
    const r = await post('/api/inscription', { pseudo: '${B}', mdp: 'patrocle-1' });
    window.jB = r.jeton;
    await post('/api/partie', { salle: 9, ennemis: 40, heros: 'soldier', arme: 'spear' }, jB);
    await post('/api/amis/ajouter', { pseudo: '${A}' }, jB);
    return true; })()`);
  await evalJs(`document.getElementById('acAmis').click(); true`);
  console.log('DEMANDE', await waitFor(`document.querySelector('#acAmisBody button[data-act="ajouter"]') !== null`, 15000));
  await sleep(400); await shot('amis-demande');
  await evalJs(`document.querySelector('#acAmisBody button[data-act="ajouter"]').click(); true`);
  console.log('AMI', await waitFor(`document.querySelector('#acAmisBody button[data-act="retirer"]') !== null`, 15000), await txt('acAmisBody'));
  await sleep(400); await shot('amis-liste');
  await evalJs(`document.getElementById('acTop').click(); true`);
  await waitFor(`document.querySelectorAll('#acTopList li').length > 0`, 15000);
  console.log('MONDE', await txt('acTopList'));
  await evalJs(`document.querySelector('#acTopList button[data-tab="amis"]').click(); true`);
  console.log('CLASSEMENT AMIS', await waitFor(`document.querySelector('#acTopList button[data-tab="amis"].accent') && document.querySelectorAll('#acTopList li').length > 0`, 15000), await txt('acTopList'));
  await sleep(400); await shot('classement-amis');
  // B ouvre son salon ; A entre dans sa salle d'armes et le voit dans « Amis »
  await evalJs(`(() => { const ws = new WebSocket('ws://' + location.host + '/ws'); window.wsB = ws; window.msgB = [];
    ws.onmessage = (e) => msgB.push(JSON.parse(e.data));
    ws.onopen = () => { ws.send(JSON.stringify({ t: 'ident', token: jB })); ws.send(JSON.stringify({ t: 'open', kind: 'orc', wpn: 'axe', token: jB })); };
    return true; })()`);
  await waitFor(`msgB.some((m) => m.t === 'created')`, 10000);
  await evalJs(`(() => { __game.startDungeon({ mode: 'solo', p1: 'soldier', w1: 'sword' }); return true; })()`);
  await waitFor(`__game.game.phase === 'hub'`, 30000);
  console.log('SALON AMI', await waitFor(`document.querySelector('#lbFriends button[data-code]') !== null`, 20000), await txt('lbFriends'));
  await sleep(1000); await shot('salle-armes-amis');
  // B invite A : bandeau d'invitation, A rejoint
  await sleep(2200);
  await evalJs(`wsB.send(JSON.stringify({ t: 'invite', name: '${A}' })); true`);
  console.log('INVITATION', await waitFor(`document.getElementById('lbInvite').textContent.length > 0`, 10000), await txt('lbInvite'));
  await sleep(600); await shot('invitation');
  await evalJs(`document.querySelector('#lbInvite button[data-act="join"]').click(); true`);
  console.log('REJOINT', await waitFor(`msgB.some((m) => m.t === 'peer')`, 10000), await evalJs(`msgB.map((m) => m.t).join(',')`));
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
const wpn = { tome: 'tome', staff: 'staff', shop: 'sword', sorcier: 'sword', gloves: 'gloves', visee: 'bow' }[scenario] ?? 'tome';
await evalJs(`localStorage.setItem('spartiate-cfg', JSON.stringify({ game: 'dungeon', mode: 'solo', diff: '1', p1: '${scenario === 'gloves' ? 'soldier' : 'archer'}', p2: 'orc', w1: '${wpn}', arena: 'colisee' })); true`);
// le panneau F2 demande un code : déverrouillé pour cet onglet (sauf dans le scénario qui teste ce verrou)
if (scenario !== 'code') await evalJs(`sessionStorage.setItem('spartiate-dbg', '1'); true`);
await send('Page.navigate', { url: GAME + '/?dungeon&debug' });
const ok = await waitFor(`document.getElementById('loading').classList.contains('hidden') && !document.getElementById('hud').classList.contains('hidden')`);
console.log('CHARGE', ok);
await sleep(2500);
await shot('salle-armes');
// clic dans la page pour qu'elle ait le focus clavier
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 600, button: 'left', clickCount: 1 });
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 600, button: 'left', clickCount: 1 });

if (scenario === 'sorcier') {
  // gros plan recadré autour d'un point du monde (projeté par la caméra du jeu)
  const zoomAt = async (name, x, y, z, w = 320, h = 240, scale = 2) => {
    const c = await evalJs(`(() => { const v = new spartiate.camera.position.constructor(${x}, ${y}, ${z}).project(spartiate.camera);
      return [(v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight]; })()`);
    const r = await send('Page.captureScreenshot', { format: 'png', clip: { x: Math.max(0, c[0] - w / 2), y: Math.max(0, c[1] - h / 2), width: w, height: h, scale } });
    const f = path.join(outDir, `${String(++shotN).padStart(2, '0')}-${name}.png`);
    fs.writeFileSync(f, Buffer.from(r.result.data, 'base64'));
    console.log('CAPTURE', f);
  };
  const st = () => evalJs(`(() => { const p = spartiate.sim.f[0]; return JSON.stringify({ shop: p.shop, shopK: p.shopK, spell: p.spell, kind: p.kind, pv: Math.round(p.hp), stoneT: +(p.stoneT || 0).toFixed(1), totT: +(p.totT || 0).toFixed(1),
    talk: document.getElementById('talkWho').textContent + ' : ' + document.getElementById('talkTxt').textContent, panneau: !document.getElementById('shop').classList.contains('hidden'), nom: document.getElementById('shopName').textContent, hud: document.getElementById('spn1').textContent + ' ' + document.getElementById('spc1').textContent }); })()`);
  await zoomAt('tente', -3.2, 0.9, -5.4, 420, 300);
  await evalJs(`(() => { const p = spartiate.sim.f[0]; p.x = -3.1; p.z = -2.3; return true; })()`);
  await sleep(1500); await shot('approche'); console.log('ETAT', await st());
  await evalJs(`(() => { const p = spartiate.sim.f[0]; p.x = -3.1; p.z = -3.55; p.pad = -1; return true; })()`);
  await sleep(1800); await shot('etal'); console.log('ETAT', await st());
  await tap('KeyD'); await sleep(700); await shot('defile-1'); console.log('ETAT', await st());
  await tap('KeyA'); await sleep(250); await tap('KeyA'); await sleep(900); await shot('defile-pierre'); console.log('ETAT', await st());
  // choix direct : touche 9 = Totem de vie
  await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Digit9', key: '9', windowsVirtualKeyCode: 57 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Digit9', key: '9', windowsVirtualKeyCode: 57 });
  await sleep(700); await shot('appris'); console.log('ETAT touche 9', await st());
  // salle 1 : le totem soigne
  await passDoor();
  console.log('SALLE 1', await waitFor(`spartiate.sim.g.room === 1 && spartiate.sim.g.phase === 'fight'`, 60000));
  await evalJs(`(() => { const s = spartiate.sim; s.debugGod(true); for (const e of s.f) if (e.team === 1) { e.x = 5; e.z = 5; } s.f[0].hp = 40; return true; })()`);
  await tap('KeyQ'); await sleep(1500);
  console.log('ETAT totem', await st());
  await shot('totem');
  const p0 = await evalJs(`JSON.stringify([spartiate.sim.f[0].x, spartiate.sim.f[0].z])`);
  const [tx, tz] = JSON.parse(p0);
  await zoomAt('totem-pres', tx, 0.6, tz, 360, 280);
  await sleep(2500); console.log('ETAT soins', await st());
  // Peau de pierre
  await evalJs(`(() => { const p = spartiate.sim.f[0]; p.spell = 'stone'; p.spellCd = 0; return true; })()`);
  await tap('KeyQ'); await sleep(1200);
  console.log('ETAT pierre', await st());
  const p1 = JSON.parse(await evalJs(`JSON.stringify([spartiate.sim.f[0].x, spartiate.sim.f[0].z])`));
  await zoomAt('pierre', p1[0], 0.8, p1[1], 300, 260);
  await hold(['KeyD'], 900); await shot('pierre-marche');
  console.log('ETAT', await st());
  console.log('GPU', await evalJs(`JSON.stringify(spartiate.renderer.info.memory)`));
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'shop') {
  // le marchand : on approche (bulle « Approche… »), on monte sur sa dalle, on fait défiler, on achète
  const st = () => evalJs(`(() => { const p = spartiate.sim.f[0]; return JSON.stringify({ shop: p.shop, wpn: p.wpn, x: +p.x.toFixed(2), z: +p.z.toFixed(2), talk: document.getElementById('talkTxt').textContent, panneau: !document.getElementById('shop').classList.contains('hidden'), nom: document.getElementById('shopName').textContent }); })()`);
  await evalJs(`(() => { const p = spartiate.sim.f[0]; p.x = 3.4; p.z = -2.2; return true; })()`);
  await sleep(1200); await shot('approche'); console.log('ETAT', await st());
  await hold(['KeyW'], 700); await sleep(300);
  console.log('ETAT', await st());
  if (!(await evalJs('spartiate.sim.f[0].shop > 0'))) await evalJs(`(() => { const p = spartiate.sim.f[0]; p.x = 3.4; p.z = -3.85; p.pad = -1; return true; })()`);
  await sleep(1600); await shot('boutique'); console.log('ETAT', await st());
  await tap('KeyD'); await sleep(700); await shot('defile-1'); console.log('ETAT', await st());
  await tap('KeyD'); await sleep(250); await tap('KeyD'); await sleep(250); await tap('KeyD'); await sleep(700); await shot('defile-4'); console.log('ETAT', await st());
  await tap('KeyF'); await sleep(500); await shot('achat'); console.log('ETAT', await st());
  await sleep(1500); await shot('apres-achat'); console.log('ETAT', await st());
  // retour et choix direct par la touche 9 (arc)
  await hold(['KeyS'], 500); await hold(['KeyW'], 700); await sleep(300);
  if (!(await evalJs('spartiate.sim.f[0].shop > 0'))) await evalJs(`(() => { const p = spartiate.sim.f[0]; p.x = 3.4; p.z = -3.85; p.pad = -1; return true; })()`);
  await sleep(600);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Digit9', key: '9', windowsVirtualKeyCode: 57 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Digit9', key: '9', windowsVirtualKeyCode: 57 });
  await sleep(500); console.log('ETAT touche 9', await st());
  await sleep(1500); await shot('arc');
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'gloves') {
  // gros plan : capture recadrée autour du héros (position projetée par la caméra du jeu), ×3
  const zoom = async (name, face = true) => {
    // le héros se tourne vers la caméra (vue de face)
    if (face) await evalJs(`(() => { const p = spartiate.sim.f[0], c = spartiate.camera.position; p.yaw = p.visTarget = Math.atan2(c.x - p.x, c.z - p.z) - 0.5; return true; })()`);
    const c = await evalJs(`(() => { const p = spartiate.sim.f[0], v = new spartiate.camera.position.constructor(p.x, p.y + 0.9, p.z).project(spartiate.camera);
      return [(v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight]; })()`);
    const r = await send('Page.captureScreenshot', { format: 'png', clip: { x: Math.max(0, c[0] - 110), y: Math.max(0, c[1] - 120), width: 220, height: 220, scale: 3 } });
    const f = path.join(outDir, `${String(++shotN).padStart(2, '0')}-${name}.png`);
    fs.writeFileSync(f, Buffer.from(r.result.data, 'base64'));
    console.log('CAPTURE', f);
  };
  const hero = () => evalJs(`(() => { const p = spartiate.sim.f[0]; return JSON.stringify({ wpn: p.wpn, armor: +p.armor.toFixed(3), etat: p.state, garde: Math.round(p.guard), pv: Math.round(p.hp) }); })()`);
  console.log('ETAT', await hero());
  await zoom('repos');
  await key('keyDown', 'KeyG'); await sleep(900); await zoom('garde'); console.log('ETAT', await hero()); await key('keyUp', 'KeyG');
  await sleep(400);
  await tap('KeyF'); await sleep(150); await zoom('coup-1');
  await sleep(250); await tap('KeyF'); await sleep(150); await zoom('coup-2');
  await sleep(250); await tap('KeyF'); await sleep(150); await zoom('coup-3');
  // la boutique : les gants sur le comptoir (8e arme)
  await evalJs(`(() => { const p = spartiate.sim.f[0]; p.x = 3.4; p.z = -3.85; p.pad = -1; return true; })()`);
  await sleep(1500);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Digit8', key: '8', windowsVirtualKeyCode: 56 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Digit8', key: '8', windowsVirtualKeyCode: 56 });
  await sleep(300);
  await tap('KeyD'); await sleep(300); await tap('KeyA'); await sleep(1500);
  await shot('boutique-gants');
  console.log('ETAT', await hero(), await evalJs(`document.getElementById('shopName').textContent + ' | ' + document.getElementById('talkTxt').textContent`));
  await hold(['KeyS'], 600);
  await passDoor();
  await sleep(2600);
  for (let k = 0; k < 6; k++) {
    await key('keyDown', 'KeyG'); await sleep(700); await key('keyUp', 'KeyG');
    await tap('KeyF'); await sleep(300); await tap('KeyF'); await sleep(300);
    if (k % 2) await zoom('salle-1-' + k); else await shot('salle-1-' + k);
    console.log('ETAT', await hero(), await evalJs(`(() => { const s = spartiate.sim; return s.g.phase + ' salle ' + s.g.room + ' ennemis ' + s.foesLeft + ' vues ' + spartiate.views.length + '/' + s.f.length; })()`));
  }
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'morsure') {
  // morsure préparée de Cerbère : il se ramasse (arc rouge au sol), se lance puis mord
  await evalJs(`spartiate.debugGoto(15); true`);
  await waitFor(`spartiate.sim.room.lair === 'cerbere' && spartiate.sim.g.phase === 'fight'`, 90000);
  await evalJs(`(() => { const s = spartiate.sim, e = s.f.find((f) => f.foe === 'cerbere'), p = s.f[0]; s.debugGod(true); e.spCd = 999; s.ais[e.idx] = null;
    Object.assign(e, { x: 0, z: -1, vx: 0, vz: 0, yaw: 0, visTarget: 0 }); Object.assign(p, { x: 0, z: 1.2 }); spartiate.views[0].snapPos = true; return true; })()`);
  await sleep(1500);
  const bite = async (label) => {
    await evalJs(`(() => { const s = spartiate.sim, e = s.f.find((f) => f.foe === 'cerbere'); s.startAttack(e, false); return true; })()`);
    await waitFor(`(() => { const e = spartiate.sim.f.find((f) => f.foe === 'cerbere'); return e.state === 'attack' && e.stateT > 0.3; })()`, 30000);
    await shot(label + '-preparation');
    console.log('ETAT', await evalJs(`(() => { const e = spartiate.sim.f.find((f) => f.foe === 'cerbere'); return e.state + ' ' + e.stateT.toFixed(2); })()`));
    await waitFor(`(() => { const e = spartiate.sim.f.find((f) => f.foe === 'cerbere'); return e.state === 'attack' && e.stateT > 0.62; })()`, 30000);
    await shot(label + '-bond');
    await waitFor(`spartiate.sim.f.find((f) => f.foe === 'cerbere').state !== 'attack'`, 30000);
  };
  await bite('morsure');
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'cerbere') {
  // salle d'armes au milieu de sa prairie, puis l'antre de Cerbère et ses attaques (outil de débogage)
  const info = () => evalJs(`(() => { const r = spartiate.renderer.info; return JSON.stringify({ appels: r.render.calls, triangles: r.render.triangles, programmes: r.programs.length, geos: r.memory.geometries, textures: r.memory.textures, fps: Math.round(1 / Math.max(1e-3, spartiate.sim.dt)) }); })()`);
  const st = () => evalJs(`(() => { const s = spartiate.sim, e = s.f.find((f) => f.foe === 'cerbere'); return JSON.stringify({ salle: s.g.room, phase: s.g.phase, antre: s.room.lair, boss: e && [e.state, e.sp, e.spA, Math.round(e.hp)], chiens: s.f.filter((f) => f.foe === 'hound' && f.state !== 'dead').length, heros: [Math.round(s.f[0].hp), s.f[0].state], titre: document.getElementById('biome').textContent, barre: document.getElementById('bbName').textContent + ' / ' + document.getElementById('bbSub').textContent }); })()`);
  console.log('RENDU salle d\'armes', await info());
  // vue plus large de la salle d'armes : la caméra tourne autour, puis vue normale
  await shot('salle-armes-prairie');
  await evalJs(`spartiate.debugGoto(15); true`);
  console.log('ANTRE', await waitFor(`spartiate.sim.room.lair === 'cerbere' && spartiate.sim.g.phase === 'fight'`, 60000));
  await evalJs(`(() => { const s = spartiate.sim; s.debugGod(true); const e = s.f.find((f) => f.foe === 'cerbere'); e.spCd = 99; return true; })()`);
  await sleep(1500); await shot('antre'); console.log('ETAT', await st()); console.log('RENDU antre', await info());
  // souffle de feu : le héros devant lui
  await evalJs(`(() => { const s = spartiate.sim, e = s.f.find((f) => f.foe === 'cerbere'), p = s.f[0]; Object.assign(e, { x: 0, z: -1.5 }); e.yaw = e.visTarget = 0; Object.assign(p, { x: 0.3, z: 2.2 }); spartiate.views[0].snapPos = true; return s.debugBoss('fire'); })()`);
  await waitFor(`spartiate.sim.f.find((f) => f.foe === 'cerbere').sp === 'fire'`, 5000); await sleep(250);
  await shot('feu-preparation'); console.log('ETAT', await st());
  await waitFor(`(() => { const e = spartiate.sim.f.find((f) => f.foe === 'cerbere'); return e.sp === 'fire' && e.spA === 1 && e.spT > 0.4; })()`, 20000);
  await shot('feu-souffle'); console.log('ETAT', await st());
  await waitFor(`!spartiate.sim.f.find((f) => f.foe === 'cerbere').sp`, 90000); await sleep(600);
  await evalJs(`spartiate.sim.debugBoss('slam')`);
  await waitFor(`(() => { const e = spartiate.sim.f.find((f) => f.foe === 'cerbere'); return e.sp === 'slam' && e.spA === 1; })()`, 60000);
  await shot('bond'); console.log('ETAT', await st());
  await waitFor(`!spartiate.sim.f.find((f) => f.foe === 'cerbere').sp`, 90000); await sleep(600);
  await evalJs(`(() => { const s = spartiate.sim, p = s.f[0]; Object.assign(p, { x: 0, z: 5 }); spartiate.views[0].snapPos = true; return s.debugBoss('charge'); })()`);
  await waitFor(`(() => { const e = spartiate.sim.f.find((f) => f.foe === 'cerbere'); return e.sp === 'charge' && e.spA === 1; })()`, 60000);
  await shot('charge'); console.log('ETAT', await st());
  await waitFor(`!spartiate.sim.f.find((f) => f.foe === 'cerbere').sp && spartiate.sim.f.find((f) => f.foe === 'cerbere').state !== 'stun'`, 90000); await sleep(600);
  await evalJs(`spartiate.sim.debugBoss('rage')`);
  await waitFor(`spartiate.sim.f.some((f) => f.foe === 'hound')`, 20000); await sleep(1500);
  await shot('rage-chiens'); console.log('ETAT', await st(), 'vues', await evalJs(`spartiate.views.length + '/' + spartiate.sim.f.length`));
  // allers-retours salle d'armes <-> antre : les compteurs de mémoire doivent se stabiliser
  for (let k = 0; k < 2; k++) {
    await evalJs(`spartiate.debugGoto(0); true`); await sleep(3000);
    console.log('RENDU salle d\'armes', k + 1, await info());
    await evalJs(`spartiate.debugGoto(15); true`); await sleep(3000);
    console.log('RENDU antre', k + 1, await info());
  }
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'biomes') {
  // saut direct dans des salles de chaque biome (mines 6-10, ruines 11-15, forge 16-20 ; boss tous les 5)
  for (const n of [6, 8, 10, 11, 13, 15, 16, 18, 20]) {
    await evalJs(`(() => { const s = spartiate.sim; s.g.room = ${n - 1}; s.newRoom(); s.f[0].hp = s.f[0].maxHp = 9999; return true; })()`);
    await sleep(600);
    const titre = await evalJs(`document.getElementById('biome').className + ' ' + document.getElementById('biome').textContent`);
    await sleep(1900);
    await shot('salle-' + n);
    console.log('SALLE', n, 'titre:', titre, 'obstacles:', await evalJs(`JSON.stringify(spartiate.sim.room.obs.map((o) => o.kind))`));
  }
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'visee') {
  // salle 1, ennemis immobiles : un à droite du héros (+x), les autres loin
  await evalJs(`spartiate.debugGoto(1); true`);
  await waitFor(`spartiate.sim.g.phase === 'fight'`, 60000);
  const place = () => evalJs(`(() => { const s = spartiate.sim; s.debugGod(true); let k = 0; for (const e of s.f) if (e.team === 1) { s.ais[e.idx] = null; Object.assign(e, k++ ? { x: -6, z: 6 } : { x: 4, z: 0 }); spartiate.views[e.idx].snapPos = true; }
    Object.assign(s.f[0], { x: 0, z: 0 }); spartiate.views[0].snapPos = true; s.pr.length = 0; return true; })()`);
  await place();
  await sleep(1500);
  // position à l'écran d'un point du monde (à hauteur de poitrine)
  const scr = (x, z) => evalJs(`(() => { const v = new spartiate.camera.position.constructor(${x}, 1, ${z}).project(spartiate.camera); return [Math.round((v.x + 1) / 2 * innerWidth), Math.round((1 - v.y) / 2 * innerHeight)]; })()`);
  const arrow = () => evalJs(`(() => { const a = spartiate.sim.pr[0]; return a ? [+a.vx.toFixed(1), +a.vz.toFixed(1)] : null; })()`);
  const [mx, my] = await scr(0, -4);    // on vise le fond de la salle (-z), loin de l'ennemi
  for (const d of [30, 0]) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx + d, y: my + d });
  await sleep(600);
  console.log('RETICULE', await evalJs(`JSON.stringify({ visible: __game.reticle?.visible ?? null, curseur: document.querySelector('canvas').style.cursor })`));
  await place();
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mx, y: my, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mx, y: my, button: 'left', clickCount: 1 });
  await waitFor(`spartiate.sim.pr.length > 0`, 20000);
  console.log('SOURIS fleche (vx, vz) vers -z :', await arrow());
  await shot('souris-tir');
  // clic droit maintenu = bloquer
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mx, y: my, button: 'right', clickCount: 1 });
  await waitFor(`spartiate.sim.f[0].state === 'block'`, 10000);
  console.log('CLIC DROIT', await evalJs(`spartiate.sim.f[0].state`));
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mx, y: my, button: 'right', clickCount: 1 });
  // touche d'attaque du clavier : retour à la visée automatique (vers l'ennemi, +x)
  await sleep(500); await place(); await sleep(300);
  await tap('KeyF');
  await waitFor(`spartiate.sim.pr.length > 0`, 20000);
  console.log("CLAVIER flèche vers l'ennemi (+x) :", await arrow(), 'curseur :', await evalJs(`document.querySelector('canvas').style.cursor || 'normal'`));
  // manette simulée : stick droit vers la gauche de l'écran + bouton X
  await evalJs(`(() => { const b = () => Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
    window.__pad = { index: 0, id: 'manette de test', connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: b() };
    navigator.getGamepads = () => [window.__pad]; return true; })()`);
  const pad = (axes, btn) => evalJs(`(() => { const p = window.__pad; p.axes = ${JSON.stringify(axes)}; p.buttons.forEach((x, i) => { x.pressed = ${JSON.stringify(btn)}.includes(i); x.value = x.pressed ? 1 : 0; }); return true; })()`);
  await sleep(500); await place(); await sleep(300);
  await pad([0, 0, -1, 0], []); await sleep(300);
  await pad([0, 0, -1, 0], [2]); await sleep(250);
  await pad([0, 0, -1, 0], []);
  await waitFor(`spartiate.sim.pr.length > 0`, 20000);
  const left = await evalJs(`(() => { const a = spartiate.sim.pr[0], c = spartiate.camera; const v = new c.position.constructor(a.vx, 0, a.vz); const r = new c.position.constructor(1, 0, 0).applyQuaternion(c.quaternion); return +(v.x * r.x + v.z * r.z).toFixed(1); })()`);
  console.log("MANETTE flèche vers la gauche de l'écran (composante droite < 0) :", left);
  await shot('manette-tir');
  await pad([0, 0, 0, 0], []);
  // stick gauche : le héros avance
  const x0 = await evalJs(`spartiate.sim.f[0].x`);
  await pad([1, 0, 0, 0], []); await sleep(1200); await pad([0, 0, 0, 0], []);
  console.log('MANETTE déplacement', (await evalJs(`spartiate.sim.f[0].x`)) - x0 > 0.3 || (await evalJs(`Math.hypot(spartiate.sim.f[0].x, spartiate.sim.f[0].z)`)) > 0.3);
  // Start = pause, croix bas = bouton suivant, A = valider (Reprendre)
  await pad([0, 0, 0, 0], [9]); await sleep(300); await pad([0, 0, 0, 0], []); await sleep(400);
  console.log('PAUSE', await evalJs(`__game.game.paused`), await evalJs(`document.querySelector('#pause .padfocus')?.id`));
  await pad([0, 0, 0, 0], [13]); await sleep(300); await pad([0, 0, 0, 0], []); await sleep(300);
  console.log('BAS', await evalJs(`document.querySelector('#pause .padfocus')?.id`));
  await shot('manette-pause');
  await pad([0, 0, 0, 0], [12]); await sleep(300); await pad([0, 0, 0, 0], []); await sleep(300);
  await pad([0, 0, 0, 0], [0]); await sleep(300); await pad([0, 0, 0, 0], []); await sleep(400);
  console.log('REPRISE', !(await evalJs(`__game.game.paused`)));
  // réglage « Visée : automatique » (bouton de la pause) : la souris ne vise plus, le tir va vers l'ennemi (+x)
  await evalJs(`document.getElementById('pauseAimBtn').click(); true`);
  console.log('REGLAGE', await evalJs(`document.getElementById('aimBtn').textContent + ' / ' + localStorage.getItem('spartiate-visee')`));
  await place(); await sleep(300);
  for (const d of [30, 0]) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx + d, y: my + d });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mx, y: my, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mx, y: my, button: 'left', clickCount: 1 });
  await waitFor(`spartiate.sim.pr.length > 0`, 20000);
  console.log("AUTO flèche vers l'ennemi (+x) :", await arrow(), 'réticule :', await evalJs(`__game.reticle.visible`), 'curseur :', await evalJs(`document.querySelector('canvas').style.cursor || 'normal'`));
  await shot('visee-auto');
  await evalJs(`document.getElementById('aimBtn').click(); true`);
  console.log('RETOUR', await evalJs(`document.getElementById('pauseAimBtn').textContent + ' / ' + localStorage.getItem('spartiate-visee')`));
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'rea') {
  // à deux sur un clavier : J2 tombe à quatre pattes, J1 le relève en maintenant Bloquer (G) à côté de lui
  await evalJs(`(() => { __game.startDungeon({ mode: 'duo', p1: 'soldier', p2: 'soldier', w1: 'sword', w2: 'sword' }); return true; })()`);
  await waitFor(`__game.game.phase === 'hub'`, 30000);
  await evalJs(`spartiate.debugGoto(1); true`);
  await waitFor(`spartiate.sim.g.phase === 'fight'`, 60000);
  await evalJs(`(() => { const s = spartiate.sim; for (const e of s.f) if (e.team === 1) { e.x = 5; e.z = -5; s.ais[e.idx] = null; }
    const e = s.f.find((x) => x.team === 1), p = s.f[1]; p.hp = 1; s.damage(e, p, 999, 0, 0.3, 0, 1, 0);
    Object.assign(p, { x: 0, z: 0 }); Object.assign(s.f[0], { x: 1, z: 0.3 }); spartiate.views[0].snapPos = spartiate.views[1].snapPos = true; return p.down; })()`);
  await sleep(2500);
  await shot('a-terre');
  // gros plan sur J2 à quatre pattes (J1 écarté le temps de la capture)
  await evalJs(`(() => { const s = spartiate.sim; Object.assign(s.f[0], { x: 3, z: 3 }); spartiate.views[0].snapPos = true; return true; })()`);
  await sleep(1500);
  {
    const c = await evalJs(`(() => { const p = spartiate.sim.f[1], v = new spartiate.camera.position.constructor(p.x, p.y + 0.6, p.z).project(spartiate.camera); return [(v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight]; })()`);
    const r = await send('Page.captureScreenshot', { format: 'png', clip: { x: Math.max(0, c[0] - 110), y: Math.max(0, c[1] - 110), width: 220, height: 220, scale: 3 } });
    fs.writeFileSync(path.join(outDir, 'a-terre-gros-plan.png'), Buffer.from(r.result.data, 'base64'));
  }
  await evalJs(`(() => { const s = spartiate.sim; Object.assign(s.f[0], { x: 1, z: 0.3 }); spartiate.views[0].snapPos = true; return true; })()`);
  await sleep(500);
  const st = () => evalJs(`(() => { const p = spartiate.sim.f[1]; return JSON.stringify({ etat: p.state, down: p.down, revT: +p.revT.toFixed(2), pv: p.hp, j1: spartiate.sim.f[0].state }); })()`);
  console.log('ETAT', await st());
  await key('keyDown', 'KeyG');
  await waitFor(`spartiate.sim.f[1].revT > 1.3`, 120000);
  await shot('releve-en-cours'); console.log('ETAT', await st());
  await waitFor(`!spartiate.sim.f[1].down`, 120000);
  await key('keyUp', 'KeyG');
  await sleep(800);
  await shot('releve'); console.log('ETAT', await st());
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'carte') {
  // carte des chemins : porte de la salle d'armes → carte, choix au clavier, consultation (M), événement « ? »,
  // salle d'élite (objets rares sur piédestaux), salle au trésor
  const st = () => evalJs(`(() => { const s = spartiate.sim, g = s.g, vis = (id) => !document.getElementById(id).classList.contains('hidden');
    return JSON.stringify({ salle: g.room, acte: g.act, type: g.roomType, phase: g.phase, courant: s.map?.currentId, carte: vis('mapOv'), noeuds: document.querySelectorAll('#mapOv .map-node, #mapOv [data-id]').length,
      evt: vis('eventOv') ? document.getElementById('evTitle').textContent : '', choix: document.querySelectorAll('#evChoices button').length, log: g.eventLog,
      pk: s.pk.map((o) => o.t + ':' + o.v + ':' + o.q), objets: s.f[0].items, timer: document.getElementById('timer').textContent, lbl: document.getElementById('roundLbl').textContent }); })()`);
  await evalJs(`(() => { const g = spartiate.sim.g; g.phase = 'exit'; g.t = 0; return true; })()`);
  console.log('CARTE', await waitFor(`spartiate.sim.g.phase === 'map' && !document.getElementById('mapOv').classList.contains('hidden')`, 60000));
  await sleep(800);
  console.log('ETAT', await st());
  await shot('carte');
  await tap('Digit1');
  console.log('SALLE 1', await waitFor(`spartiate.sim.g.room === 1 && ['intro', 'fight'].includes(spartiate.sim.g.phase)`, 60000));
  await sleep(1500);
  console.log('ETAT', await st());
  await shot('salle-1');
  await tap('KeyM'); await sleep(800);
  console.log('ETAT consultation', await st());
  await shot('carte-consultee');
  await tap('KeyM'); await sleep(500);
  console.log('ETAT refermee', await st());
  // événement « ? » (l'autel : un objet épique contre du sang)
  await evalJs(`(() => { const s = spartiate.sim; s.newRoom({ id: '2-0', floor: 2, col: 0, type: 'event', next: [], roomSeed: 77 }); s.g.eventId = 'autel'; return true; })()`);
  console.log('EVENEMENT', await waitFor(`!document.getElementById('eventOv').classList.contains('hidden')`, 30000));
  await sleep(1200);
  console.log('ETAT', await st());
  await shot('evenement');
  await tap('Digit1'); await sleep(1500);
  console.log('ETAT choisi', await st());
  await shot('evenement-choisi');
  // élite : champion, puis objets rares sur des piédestaux
  await evalJs(`(() => { const s = spartiate.sim; s.debugGod(true); s.newRoom(s.map.nodes.find((n) => n.type === 'elite')); return true; })()`);
  await waitFor(`spartiate.sim.g.roomType === 'elite' && ['intro', 'fight'].includes(spartiate.sim.g.phase)`, 30000);
  await sleep(2000);
  await shot('elite');
  await evalJs(`spartiate.sim.debugKill(); true`);
  await sleep(2000);
  console.log('ETAT elite nettoyee', await st());
  await shot('elite-butin');
  // trésor : pas de combat, objets posés
  await evalJs(`(() => { const s = spartiate.sim; s.newRoom(s.map.nodes.find((n) => n.type === 'treasure')); return true; })()`);
  await waitFor(`spartiate.sim.g.roomType === 'treasure'`, 30000);
  await sleep(2000);
  console.log('ETAT tresor', await st());
  await shot('tresor');
  // sortie : retour sur la carte
  await evalJs(`(() => { const g = spartiate.sim.g; g.phase = 'exit'; g.t = 0; return true; })()`);
  console.log('RETOUR CARTE', await waitFor(`spartiate.sim.g.phase === 'map' && !document.getElementById('mapOv').classList.contains('hidden')`, 30000));
  await sleep(600);
  await shot('carte-2');
  console.log('INFO', await evalJs(`JSON.stringify(spartiate.renderer.info.memory) + ' programmes ' + spartiate.renderer.info.programs.length`));
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'objets') {
  // objets : salle au trésor (piédestaux, fiche de l'objet), ramassage, transformation, combo, états des ennemis,
  // lames tournoyantes et spectrales, éclairs, taille ; fin de partie avec la liste des objets
  const st = () => evalJs(`(() => { const s = spartiate.sim, p = s.f[0]; return JSON.stringify({ salle: s.g.room, rn: s.g.rn, phase: s.g.phase, vault: s.g.vault, pk: s.pk.map((o) => o.t + ':' + o.v + ':' + o.q), objets: p.items, tf: p.tf, combos: p.combos, taille: p.size, fiche: document.getElementById('itemCard').classList.contains('hidden') ? '' : document.getElementById('icName').textContent, hud: document.getElementById('it1').children.length, lbl: document.getElementById('roundLbl').textContent }); })()`);
  await evalJs(`spartiate.debugGoto(2); true`);
  await waitFor(`spartiate.sim.g.phase === 'fight'`, 60000);
  await evalJs(`(() => { const s = spartiate.sim; s.debugVault(); return true; })()`);
  await waitFor(`spartiate.sim.g.vault && document.getElementById('timer').textContent.includes('TRÉSOR')`, 30000);
  await sleep(1500);
  console.log('ETAT', await st());
  await shot('salle-tresor');
  // devant le premier piédestal : la fiche s'affiche
  await evalJs(`(() => { const s = spartiate.sim, o = s.pk[0], p = s.f[0]; p.x = o.x + (s.room.exit === 'z' ? 0 : 1.6); p.z = o.z + (s.room.exit === 'z' ? 1.6 : 0); spartiate.views[0].snapPos = true; return true; })()`);
  await sleep(1200);
  console.log('ETAT', await st());
  await shot('fiche-objet');
  // on marche dessus : pris, annonce, icône dans le HUD
  await evalJs(`(() => { const s = spartiate.sim, o = s.pk[0], p = s.f[0]; p.x = o.x; p.z = o.z; return true; })()`);
  await sleep(700);
  console.log('ETAT', await st());
  await shot('objet-pris');
  // une transformation (feu), un combo (silex + givre), des lames tournoyantes, un titan
  await evalJs(`(() => { const s = spartiate.sim; for (const id of ['silex', 'naphte', 'braise', 'givre', 'anneau', 'titan', 'fantome', 'tonnerre', 'cigue']) s.debugItem(0, id); return true; })()`);
  await sleep(2600);
  console.log('ETAT', await st());
  await shot('transformation');
  // salle suivante : ennemis brûlés, empoisonnés, gelés, en discorde
  await evalJs(`spartiate.debugGoto(3); true`);
  await waitFor(`spartiate.sim.g.phase === 'fight'`, 60000);
  await evalJs(`(() => { const s = spartiate.sim, p = s.f[0], foes = s.f.filter((e) => e.team === 1); s.debugGod(true);
    foes.forEach((e, k) => { [() => s.ignite(p, e, 4, 5), () => s.poison(p, e, 5), () => s.freeze(p, e, 5), () => s.confuse(p, e, 5), () => s.chill(e, 5)][k % 5](); });
    return foes.length; })()`);
  await sleep(500);
  await evalJs(`(() => { const s = spartiate.sim, p = s.f[0], e = s.f.find((f) => f.team === 1 && f.state !== 'dead'); if (e) s.zap(p, e, 3, 1, false); return true; })()`);
  await sleep(120);
  await shot('etats-ennemis');
  console.log('ENNEMIS', await evalJs(`JSON.stringify(spartiate.sim.f.filter((e) => e.team === 1).map((e) => [e.kind, e.sBurnT > 0, e.sPsn > 0, e.sFrz > 0, e.sConf > 0, e.sChill > 0]))`));
  // lames spectrales (roulade avec le Fantôme)
  await tap('Space'); await sleep(200);
  await shot('roulade');
  console.log('INFO', await evalJs(`JSON.stringify(spartiate.renderer.info.memory) + ' programmes ' + spartiate.renderer.info.programs.length`));
  // fin de partie : liste des objets
  await evalJs(`(() => { const s = spartiate.sim, p = s.f[0]; s.debugGod(false); p.phoenix = 0; p.armor = 0; s.damage(s.f.find((f) => f.team === 1) ?? p, p, 99999, 0, 0.3, p.x, 1, p.z); return p.state; })()`);
  console.log('FIN', await waitFor(`!document.getElementById('result').classList.contains('hidden')`, 30000), await evalJs(`document.getElementById('resItems').textContent`));
  await sleep(600);
  await shot('fin');
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'invite') {
  // menu sans compte : bloc Compte avec l'explication du jeu en invité, puis partie lancée en invité
  await send('Page.navigate', { url: GAME + '/?debug' });
  await waitFor(`!document.getElementById('menu').classList.contains('hidden')`, 60000);
  await sleep(2500);
  console.log('COMPTE', await evalJs(`!document.getElementById('acctSec').classList.contains('hidden')`), '|', await evalJs(`document.getElementById('acGuest').textContent.slice(0, 60)`));
  await shot('menu-invite');
  await evalJs(`(() => { __game.startDungeon({ mode: 'solo', p1: 'orc', w1: 'sword' }); return true; })()`);
  console.log('PARTIE', await waitFor(`__game.game.phase === 'hub'`, 30000), 'héros', await evalJs(`__game.sim.f[0].kind`));
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'code') {
  // F2 : le panneau de débogage demande un code ; un mauvais code est refusé (le bon : CODE_DBG=… dans l'environnement)
  const f2 = async () => { await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'F2', key: 'F2', windowsVirtualKeyCode: 113 }); await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'F2', key: 'F2', windowsVirtualKeyCode: 113 }); await sleep(300); };
  const vis = (id) => evalJs(`!document.getElementById('${id}').classList.contains('hidden')`);
  const typeCode = async (c) => { await evalJs(`(() => { const i = document.getElementById('dbgCode'); i.value = ${JSON.stringify(c)}; document.getElementById('dbgCodeGo').click(); return true; })()`); await sleep(300); };
  await f2();
  console.log('F2 : verrou', await vis('dbgLock'), '| panneau', await vis('dbg'));
  await typeCode('mauvais');
  console.log('mauvais code : verrou', await vis('dbgLock'), '| panneau', await vis('dbg'), '|', await evalJs(`document.getElementById('dbgCodeMsg').textContent`));
  await shot('code-refuse');
  if (process.env.CODE_DBG) {
    await typeCode(process.env.CODE_DBG);
    console.log('bon code : verrou', await vis('dbgLock'), '| panneau', await vis('dbg'));
    await shot('panneau-ouvert');
    await f2(); await f2();
    console.log('F2 F2 (sans redemander le code) : verrou', await vis('dbgLock'), '| panneau', await vis('dbg'));
  }
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'boss') {
  // outil de débogage (F2) : salle du colosse, invincible, attaques spéciales, rage, téléportation au clic
  const clk = (sel) => evalJs(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`);
  const boss = () => evalJs(`(() => { const s = spartiate.sim, e = s.f.find((o) => o.foe === 'colosse'); return JSON.stringify({ salle: s.g.room, phase: s.g.phase, boss: e && [e.state, e.sp, Math.round(e.hp), e.maxHp, e.rage], heros: [s.f[0].state, Math.round(s.f[0].hp), +s.f[0].x.toFixed(1), +s.f[0].z.toFixed(1)], ennemis: s.foesLeft, vues: spartiate.views.length + '/' + s.f.length, barre: document.getElementById('bossBar').className, nom: document.getElementById('bbName').textContent, info: document.getElementById('dbgInfo').textContent }); })()`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'F2', key: 'F2', windowsVirtualKeyCode: 113 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'F2', key: 'F2', windowsVirtualKeyCode: 113 });
  await sleep(300);
  console.log('PANNEAU', await evalJs(`!document.getElementById('dbg').classList.contains('hidden')`));
  await clk('[data-room="10"]'); await clk('#dbgGod');
  await sleep(2200); await shot('colosse-arrivee'); console.log('ETAT', await boss());
  await sleep(1200);
  await clk('[data-boss="slam"]'); await sleep(350); await shot('saut-zone'); console.log('ETAT', await boss());
  await sleep(700); await shot('saut-impact'); console.log('ETAT', await boss());
  await sleep(1500);
  await evalJs(`(() => { const s = spartiate.sim, e = s.f.find((o) => o.foe === 'colosse'); s.debugTp(0, e.x, e.z + 5.5); return true; })()`);
  await sleep(300);
  await clk('[data-boss="charge"]'); await sleep(450); await shot('charge-couloir'); console.log('ETAT', await boss());
  await sleep(900); await shot('charge-fin'); console.log('ETAT', await boss());
  await sleep(1500);
  await clk('[data-boss="rage"]'); await sleep(600); await shot('rage'); console.log('ETAT', await boss());
  await sleep(1600); await shot('rage-renforts'); console.log('ETAT', await boss());
  // téléportation au clic
  await clk('#dbgTp');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 400, y: 450, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 400, y: 450, button: 'left', clickCount: 1 });
  await sleep(500); console.log('ETAT tp', await boss());
  await clk('[data-foe="boss"]'); await sleep(800); console.log('ETAT apparition', await boss());
  await clk('#dbgKill'); await sleep(1500); await shot('vaincu'); console.log('ETAT', await boss());
  await clk('[data-room="5"]'); await sleep(2500); await shot('chef-orc'); console.log('ETAT', await boss());
  await clk('[data-room="0"]'); await sleep(1500); await shot('salle-armes-retour'); console.log('ETAT', await boss());
  console.log('ERREURS', errors.length);
  for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
  ws.close();
  process.exit(0);
}
if (scenario === 'tome') {
  await tap('KeyF'); await sleep(450); await shot('invocation');
  await sleep(900); await shot('chien-1');
  await tap('KeyF'); await sleep(1400); await shot('chien-2');
}
// passage direct à la salle 1 (comme si on franchissait la porte)
await passDoor();
await sleep(2600);
await shot('salle-1');
const etat = () => evalJs(`JSON.stringify(spartiate.sim.f.map((e) => [e.kind, e.team, e.state, Math.round(e.hp)]))`);
const rec = (where) => evalJs(`(() => { const s = spartiate.sim; return s.g.phase + ' salle ' + s.g.room + ' ennemis ' + s.foesLeft + ' vues ' + spartiate.views.length + '/' + s.f.length; })()`);
if (scenario === 'tome') {
  await tap('KeyF'); await sleep(1300);
  await tap('KeyF'); await sleep(1300);
  await shot('chiens-salle-1');
  console.log('ETAT', await rec(), await etat());
  for (let k = 0; k < 8; k++) { await sleep(1200); await shot('combat-' + k); console.log('ETAT', await rec(), await etat()); }
} else {
  // le héros vise le premier ennemi : il se tourne seul vers lui
  for (let k = 0; k < 6; k++) { await tap('KeyF'); await sleep(230); await shot('feu-' + k); await sleep(500); await shot('explosion-' + k); console.log('ETAT', await rec(), await etat()); await sleep(300); }
}
console.log('ERREURS', errors.length);
for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e);
ws.close();
process.exit(0);
