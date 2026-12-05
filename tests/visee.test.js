import test from 'node:test';
import assert from 'node:assert/strict';
import { Sim, PRESS, NEUTRAL, SHOT, aimOf, aimYaw, AIM_N } from '../sim.js';
import { DungeonSim } from '../dungeon.js';
import { Rollback } from '../rollback.js';
import { CoopHost, CoopGuest } from '../coop.js';

// Visée libre (souris, stick droit) : l'arme à distance tire dans la direction visée.
function duel(kinds = ['archer', 'orc'], gap = 5) {
  const s = new Sim(1, kinds);
  s.startMatch();
  let n = 0;
  while (s.g.phase !== 'fight' && n++ < 400) s.step();
  s.f[0].x = -gap / 2; s.f[1].x = gap / 2; s.f[0].z = s.f[1].z = 0;
  s.f[0].yaw = Math.PI / 2; s.f[1].yaw = -Math.PI / 2;
  return s;
}
const run = (s, n, i0 = NEUTRAL, i1 = NEUTRAL) => { for (let k = 0; k < n; k++) s.step(i0, i1); };
const shot = (s, aim, after = 0) => {
  s.step({ ...NEUTRAL, aim, press: PRESS.atk });
  run(s, Math.ceil(SHOT.rel * 60) + 2 + after, { ...NEUTRAL, aim });
  return s.pr[0];
};

test('visée : direction codée en 256 crans, aller-retour', () => {
  assert.equal(aimOf(0), 1);
  for (const y of [0, 0.5, Math.PI / 2, -Math.PI / 2, 3, -3]) {
    const a = aimOf(y);
    assert.ok(a >= 1 && a <= AIM_N);
    const d = Math.atan2(Math.sin(aimYaw(a) - y), Math.cos(aimYaw(a) - y));
    assert.ok(Math.abs(d) <= Math.PI / AIM_N + 1e-9, `${y}`);
  }
});

test('la flèche part là où l\'on vise, pas vers l\'ennemi', () => {
  // l'ennemi est à droite (+x) ; on vise vers +z
  const s = duel();
  const a = shot(s, aimOf(0));
  assert.ok(a, 'une flèche est partie');
  assert.ok(Math.abs(a.vx) < 0.5 && a.vz > 5, `flèche vers +z (${a.vx.toFixed(2)}, ${a.vz.toFixed(2)})`);
  assert.ok(Math.abs(s.f[0].yaw) < 0.05, 'l\'archère s\'est tournée vers la visée');
  run(s, 60, { ...NEUTRAL, aim: aimOf(0) });
  assert.equal(s.f[1].hp, 100, 'l\'ennemi n\'est pas touché');
  // sans visée : verrouillage habituel sur l'ennemi
  const t = duel();
  const b = shot(t, 0);
  assert.ok(b.vx > 5 && Math.abs(b.vz) < 0.5);
});

test('visée sur l\'ennemi : touché, même collé (plus de coup d\'arc au contact)', () => {
  const s = duel();
  shot(s, aimOf(Math.PI / 2), 30);
  assert.equal(s.f[1].hp, 100 - SHOT.dmg);
  const c = duel(['archer', 'orc'], 1);
  assert.ok(shot(c, aimOf(-Math.PI / 2)), 'au contact, on tire quand même (vers -x)');
  assert.ok(c.pr[0].vx < -5);
  // une arme de corps à corps ignore la visée
  const m = duel(['soldier', 'orc']);
  m.step({ ...NEUTRAL, aim: aimOf(Math.PI), press: PRESS.atk });
  run(m, 8, { ...NEUTRAL, aim: aimOf(Math.PI) });
  assert.ok(Math.abs(m.f[0].yaw - Math.PI / 2) < 0.1, 'le guerrier reste tourné vers l\'ennemi');
});

test('donjon : la visée vaut pour le sceptre, et la hauteur suit l\'ennemi visé sur une estrade', () => {
  const s = new DungeonSim(5, ['archer'], ['staff']);
  s.start();
  while (s.g.phase !== 'fight') s.step();
  const p = s.heroes[0], e = s.f.find((x) => x.team === 1);
  for (const x of s.f) if (x.team === 1 && x !== e) x.x = 50;    // les autres loin
  p.x = 0; p.z = 0; e.x = 0; e.z = -6; e.y = 1.5;
  s.step({ ...NEUTRAL, aim: aimOf(Math.PI), press: PRESS.atk });
  let k = 0;
  while (!s.pr.length && k++ < 120) s.step({ ...NEUTRAL, aim: aimOf(Math.PI) });
  const b = s.pr[0];
  assert.equal(b.k, 1, 'boule de feu');
  assert.ok(b.vz < -3 && Math.abs(b.vx) < 0.5);
  assert.ok(b.vy > 0, 'visée vers le haut (estrade)');
});

test('en ligne : la visée passe dans les paquets du rollback, les deux simulations restent identiques', () => {
  const sims = [new Sim(4, ['archer', 'archer']), new Sim(4, ['archer', 'archer'])];
  sims.forEach((s) => s.startMatch());
  const q = [[], []];
  let now = 0;   // 4 images de latence
  const rbs = sims.map((s, me) => new Rollback(s, { me, send: (m) => q[1 - me].push([now + 4, JSON.parse(JSON.stringify(m))]) }));
  const deliver = () => { for (let k = 0; k < 2; k++) while (q[k].length && q[k][0][0] <= now) rbs[k].receive(q[k].shift()[1]); };
  let desync = 0;
  rbs.forEach((rb) => { rb.onDesync = () => desync++; });
  for (let t = 0; t < 900; t++) {
    now++; deliver();
    rbs.forEach((rb, k) => rb.tick({ ...NEUTRAL, aim: 1 + ((t * (k ? 3 : 5)) >> 3) % AIM_N, press: t % 40 === k * 7 ? PRESS.atk : 0, mx: k ? 60 : -40 }));
  }
  for (let t = 0; t < 120; t++) { now++; deliver(); rbs.forEach((rb) => rb.tick(NEUTRAL)); }
  assert.equal(desync, 0);
  assert.ok(rbs[0].stats.rollbacks > 0, 'des prédictions de visée corrigées');
  assert.ok(sims[0].pr.length + sims[0].f[0].hp + sims[0].f[1].hp > 0);
  const K = Math.max(...[...rbs[0].checks.keys()].filter((k) => rbs[1].checks.has(k)));
  assert.ok(K > 600);
  assert.equal(rbs[0].checks.get(K), rbs[1].checks.get(K));
});

test("coop en ligne : la visée de l'invité arrive chez l'hôte et oriente son tir", () => {
  const sim = new DungeonSim(7, ['soldier', 'archer'], ['sword', 'bow']);
  sim.start();
  sim.ev.length = 0;
  let now = 1000;
  const q = [];
  const peers = {};
  const host = new CoopHost(sim, { sid: 5, now: () => now, send: (m) => q.push(['guest', JSON.parse(JSON.stringify(m))]) });
  const guest = new CoopGuest({ sid: 5, now: () => now, send: (m) => q.push(['host', JSON.parse(JSON.stringify(m))]) });
  peers.host = host; peers.guest = guest;
  const step = (gi = NEUTRAL) => { now += 1000 / 60; for (const [to, m] of q.splice(0)) peers[to].receive(m); host.tick(NEUTRAL); guest.tick(gi); };
  while (sim.g.phase !== 'fight') step();
  const p = sim.f[1];
  for (const e of sim.f) if (e.team === 1) { sim.ais[e.idx] = null; e.x = 6; e.z = 0; }
  p.x = 0; p.z = 0; sim.pr.length = 0;
  const aim = aimOf(Math.PI);    // vers -z, loin des ennemis (+x)
  step({ ...NEUTRAL, aim });
  step({ ...NEUTRAL, aim, press: PRESS.atk });
  for (let k = 0; k < 60 && !sim.pr.length; k++) step({ ...NEUTRAL, aim });
  assert.equal(host.guestHold.aim, aim);
  assert.ok(sim.pr.length && sim.pr[0].o === 1, "l'invité a tiré");
  assert.ok(sim.pr[0].vz < -5 && Math.abs(sim.pr[0].vx) < 0.5, 'vers sa visée');
});
