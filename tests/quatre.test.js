import test from 'node:test';
import assert from 'node:assert/strict';
import { DungeonSim, COOP, coop, MAX_PLAYERS, pickInput } from '../dungeon.js';
import { NEUTRAL, PRESS } from '../sim.js';
import { Rollback } from '../rollback.js';
import { Rng } from '../dmath.js';

// Donjon à 4 en ligne : la simulation gère jusqu'à MAX_PLAYERS héros, le rollback autant de joueurs.
const KINDS = ['soldier', 'human', 'orc', 'knight'];
const foes = (s) => s.f.filter((e) => e.team === 1);
const room = (n, np) => { const s = new DungeonSim(3, KINDS.slice(0, np)); s.start(); s.debugGoto(n); return s; };

test('quatre héros : créés, alignés sans se chevaucher dans la salle d\'armes et à l\'entrée des salles', () => {
  assert.equal(MAX_PLAYERS, 4);
  const s = new DungeonSim(1, KINDS);
  s.startHub();
  assert.equal(s.g.np, 4);
  assert.deepEqual(s.heroes.map((p) => p.kind), KINDS);
  const xs = s.heroes.map((p) => p.x);
  for (let i = 1; i < 4; i++) assert.ok(xs[i] - xs[i - 1] >= 1, 'héros espacés');
  s.debugGoto(1);
  const pos = s.heroes.map((p) => [p.x, p.z]);
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) assert.ok(Math.hypot(pos[i][0] - pos[j][0], pos[i][1] - pos[j][1]) > 1);
  // à deux : positions d'avant
  const d = new DungeonSim(1, KINDS.slice(0, 2));
  d.startHub();
  assert.deepEqual(d.heroes.map((p) => p.x), [0.4, 1.6]);
});

test('équilibrage : chaque joueur de plus ajoute autant qu\'à deux (bornes comprises)', () => {
  assert.equal(coop(1, 'hp'), 1);
  assert.equal(coop(2, 'hp'), COOP.hp);
  assert.equal(coop(2, 'bossCd'), COOP.bossCd);
  assert.equal(coop(2, 'cap'), COOP.cap);
  assert.ok(Math.abs(coop(4, 'hp') - (COOP.hp + 2 * COOP.hpMore)) < 1e-9);
  assert.ok(coop(3, 'pow') > coop(2, 'pow') && coop(4, 'bossPow') > coop(3, 'bossPow'));
  assert.ok(coop(4, 'bossCd') >= COOP.bossCdMin && coop(4, 'bossCd') < coop(3, 'bossCd'));
  for (const n of [1, 4, 8, 12]) {
    const solo = Math.min(5, 1 + Math.floor(n / 2));
    assert.equal(foes(room(n, 4)).length, Math.min(coop(4, 'cap'), Math.ceil(solo * coop(4, 'count'))), `salle ${n} à quatre`);
    assert.ok(foes(room(n, 3)).length >= foes(room(n, 2)).length);
  }
  const b2 = foes(room(5, 2)).find((e) => e.boss), b4 = foes(room(5, 4)).find((e) => e.boss);
  assert.ok(b4.maxHp > b2.maxHp && b4.pow > b2.pow);
  assert.ok(foes(room(5, 4)).length <= coop(4, 'escortCap') + 1);
});

test('bénédictions à quatre : chacun choisit la sienne, la partie reprend quand tous ont choisi', () => {
  const s = new DungeonSim(2, KINDS);
  s.start();
  s.debugKill();
  const g = s.g;
  for (let i = 0; i < 200 && g.phase !== 'reward'; i++) {
    s.heroes.forEach((p) => { p.x = g.chestX; p.z = g.chestZ; });
    s.step(NEUTRAL, NEUTRAL, NEUTRAL, NEUTRAL);
  }
  assert.equal(g.phase, 'reward');
  for (let h = 0; h < 4; h++) assert.equal(g['pick' + h], -1);
  s.step(pickInput(0), pickInput(1), NEUTRAL, pickInput(2));
  assert.equal(g.phase, 'reward', 'J3 doit encore choisir');
  assert.ok(s.mustPick(2) && !s.mustPick(3));
  s.step(NEUTRAL, NEUTRAL, pickInput(0), NEUTRAL);
  assert.equal(g.phase, 'clear');
  assert.equal(g.pick2, 0);
  assert.equal(g.pick3, 2);
});

test('joueur parti : son héros disparaît, on ne l\'attend plus pour les bénédictions, il ne revient pas', () => {
  const s = new DungeonSim(2, KINDS);
  s.start();
  s.leave(2);
  const p = s.f[2];
  assert.equal(p.gone, 1);
  assert.equal(p.state, 'dead');
  s.debugKill();
  for (let i = 0; i < 200 && s.g.phase !== 'reward'; i++) {
    s.heroes.forEach((q) => { if (!q.gone) { q.x = s.g.chestX; q.z = s.g.chestZ; } });
    s.step();
  }
  assert.equal(s.g.phase, 'reward');
  assert.ok(!s.mustPick(2));
  s.step(pickInput(0), pickInput(0), NEUTRAL, pickInput(0));
  assert.equal(s.g.phase, 'clear');
  s.g.room = 1; s.newRoom();
  assert.equal(s.f[2].state, 'dead', 'pas relevé à la salle suivante');
  // tous les autres partis : fin de la partie
  const t = new DungeonSim(3, KINDS.slice(0, 2));
  t.start();
  for (let i = 0; i < 80; i++) t.step();
  t.f[0].hp = 0; t.die(t.f[0]); t.onKO(null, t.f[0]);
  assert.equal(t.f[0].down, 1);
  t.leave(1);
  assert.equal(t.g.phase, 'dead');
});

// ---------------- rollback à quatre ----------------
// réseau simulé : chaque paquet part vers tous les autres (ou vers m.to), avec latence, gigue et perte
function mesh(n, { latency = 3, jitter = 2, loss = 0 } = {}, seed = 5) {
  const rng = new Rng(seed), q = [];
  let now = 0;
  const send = (from) => (m, reliable) => {
    for (let to = 0; to < n; to++) {
      if (to === from || (m.dst !== undefined && m.dst !== to)) continue;
      if (!reliable && rng.next() < loss) continue;
      q.push({ at: now + latency + Math.floor(rng.next() * (jitter + 1)), to, m: JSON.parse(JSON.stringify(m)) });
    }
  };
  const deliver = (rbs) => {
    const due = q.filter((x) => x.at <= now);
    for (let i = q.length - 1; i >= 0; i--) if (q[i].at <= now) q.splice(i, 1);
    due.sort((a, b) => a.at - b.at || rng.next() - 0.5);
    for (const x of due) rbs[x.to]?.receive(x.m);
  };
  return { send, deliver, tick: () => now++, flush: () => { q.length = 0; } };
}
function script(seed) {
  const r = new Rng(seed);
  let cur = NEUTRAL;
  return () => {
    if (r.next() < 0.05) cur = { mx: Math.round(r.range(-127, 127)), mz: Math.round(r.range(-127, 127)), blk: r.next() < 0.15, press: 0 };
    return { ...cur, press: r.next() < 0.05 ? [PRESS.atk, PRESS.jump, PRESS.roll][(r.next() * 3) | 0] : 0 };
  };
}
const lastCommon = (rbs) => Math.max(...[...rbs[0].checks.keys()].filter((k) => rbs.every((r) => r.checks.has(k))));

test('rollback à quatre : les quatre navigateurs restent identiques malgré latence et pertes', () => {
  const N = 4, net = mesh(N, { latency: 4, jitter: 3, loss: 0.2 });
  const sims = Array.from({ length: N }, () => new DungeonSim(9, KINDS, ['sword', 'tome', 'bow', 'staff']));
  sims.forEach((s) => s.start());
  let desync = 0;
  const rbs = sims.map((s, me) => new Rollback(s, { me, n: N, keep: 1e9, send: net.send(me), onDesync: () => desync++ }));
  const scr = rbs.map((_, k) => script(k + 70));
  for (let t = 0; t < 2400; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb, k) => rb.tick(scr[k]())); }
  for (let t = 0; t < 150; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb) => rb.tick(NEUTRAL)); }
  assert.equal(desync, 0, 'aucune désynchronisation');
  const K = lastCommon(rbs);
  assert.ok(K > 1500, `point de contrôle commun ${K}`);
  for (const rb of rbs) assert.equal(rb.checks.get(K), rbs[0].checks.get(K));
  assert.ok(rbs.some((rb) => rb.stats.rollbacks > 0));
  // référence : on rejoue les entrées définitives
  const ref = new DungeonSim(9, KINDS, ['sword', 'tome', 'bow', 'staff']); ref.start(); ref.record = true;
  for (let k = 0; k < K; k++) { ref.step(...rbs.map((rb, j) => rbs[j].inputs[j].get(k) ?? NEUTRAL)); ref.ev.length = 0; }
  assert.equal(ref.hash(), rbs[0].checks.get(K));
});

test('rollback à trois : un invité désynchronisé est réparé par l\'hôte', () => {
  const N = 3, net = mesh(N, { latency: 2, jitter: 1 });
  const sims = Array.from({ length: N }, () => new DungeonSim(4, KINDS.slice(0, N)));
  sims.forEach((s) => s.start());
  const rbs = sims.map((s, me) => new Rollback(s, { me, n: N, send: net.send(me) }));
  const scr = rbs.map((_, k) => script(k + 3));
  for (let t = 0; t < 300; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb, k) => rb.tick(scr[k]())); }
  for (const o of [sims[2], ...rbs[2].snaps.values()]) o.f[0].x += 0.41;
  for (let t = 0; t < 500; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb, k) => rb.tick(scr[k]())); }
  for (let t = 0; t < 150; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb) => rb.tick(NEUTRAL)); }
  assert.ok(rbs[2].stats.resyncs > 0, 'l\'invité 3 a été resynchronisé');
  assert.equal(rbs[1].stats.resyncs, 0, 'l\'invité 2 n\'en avait pas besoin');
  const K = lastCommon(rbs);
  assert.ok(K > 600);
  for (const rb of rbs) assert.equal(rb.checks.get(K), rbs[0].checks.get(K));
});

test('un joueur part en pleine partie : l\'hôte renvoie son état, les autres continuent ensemble', () => {
  const N = 4, net = mesh(N, { latency: 3, jitter: 2, loss: 0.1 });
  const sims = Array.from({ length: N }, () => new DungeonSim(6, KINDS));
  sims.forEach((s) => s.start());
  let rbs = sims.map((s, me) => new Rollback(s, { me, n: N, send: net.send(me) }));
  const scr = rbs.map((_, k) => script(k + 11));
  for (let t = 0; t < 600; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb, k) => rb.tick(scr[k]())); }
  // le joueur 2 s'en va : ceux qui restent finissent par l'attendre (plus d'entrées de sa part)
  rbs[2] = null;
  for (let t = 0; t < 30; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb, k) => rb?.tick(scr[k]())); }
  // l'hôte retire son héros, envoie son état ; chacun relance une session (époque 1) depuis cet état
  sims[0].leave(2);
  const snap = JSON.parse(JSON.stringify(sims[0].save()));
  net.flush();
  for (const k of [1, 3]) sims[k].load(JSON.parse(JSON.stringify(snap)));
  rbs = rbs.map((rb, k) => (rb ? new Rollback(sims[k], { me: k, n: N, send: net.send(k), gone: [2], epoch: 1 }) : null));
  for (let t = 0; t < 1200; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb, k) => rb?.tick(scr[k]())); }
  for (let t = 0; t < 150; t++) { net.tick(); net.deliver(rbs); rbs.forEach((rb) => rb?.tick(NEUTRAL)); }
  const live = [rbs[0], rbs[1], rbs[3]];
  const K = lastCommon(live);
  assert.ok(K > snap.g.frame + 900, `la partie avance sans lui (${K})`);
  for (const rb of live) assert.equal(rb.checks.get(K), live[0].checks.get(K));
  assert.equal(sims[1].f[2].gone, 1);
  // un vieux paquet (époque 0) arrivé en retard est ignoré
  const before = rbs[1].stats.received;
  rbs[1].receive({ t: 'ri', p: 0, e: 0, f: 0, i: [[0, 0, 0]], a: [0, 0, 0, 0] });
  assert.equal(rbs[1].stats.received, before);
});
