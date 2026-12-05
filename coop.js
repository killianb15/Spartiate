// =====================================================================
//  Moteur réseau dédié au mode COOP (Donjon à 2 joueurs en ligne).
//
//  Architecture hôte-autoritaire, conçue de zéro pour le coop PvE :
//  - L'HÔTE (CoopHost) fait tourner l'unique DungeonSim de référence à 60 Hz :
//    jamais de gel, jamais de rollback sur 12 entités/IA, jamais de désynchronisation.
//  - L'INVITÉ (CoopGuest) envoie ses déplacements continus + une file d'actions
//    ponctuelles numérotées (coups, sauts, roulades, boutique) répétées
//    jusqu'à acquittement par l'hôte → aucune action perdue même sous forte perte de paquets.
//  - L'HÔTE diffuse à 30 Hz (et immédiatement sur chaque transition) des instantanés
//    compacts + les événements visuels/sonores numérotés (joués exactement une fois)
//    + le descripteur de salle jusqu'à acquittement par l'invité.
//  - L'INVITÉ interpole en douceur les positions et angles entre instantanés pour un
//    rendu fluide à 60/144 FPS même si les deux PC ont des fréquences différentes.
//  - Chaque session porte un identifiant unique `sid` : tout paquet périmé d'une
//    partie précédente est ignoré.
// =====================================================================
import { DT, NEUTRAL, PRESS, WEAPONS, AIM_N } from './sim.js';
import { FIRST_HERO, HEROES, WEAPON_IDS, shopInput, mapInput, eventInput } from './dungeon.js';
import { clamp, lerpAng, hypot } from './dmath.js';
import { sanitizeMap } from './map.js';

const SNAP_EVERY = 2;       // instantané envoyé toutes les 2 images (30 Hz)
const HEARTBEAT_EVERY = 30; // maintien de vie même à l'arrêt / fin de partie (0,5 s)
const MAX_ACTS = 16;        // actions non acquittées répétées par paquet
const MAX_EV_BUF = 120;     // tampon d'événements en attente d'acquittement
const PING_MS = 1500;       // mesure de latence toutes les 1,5 s

const r3 = (v) => Math.round(v * 1000) / 1000;
const clampI = (v) => Math.max(-127, Math.min(127, v | 0));

// ---------- Sérialisation compacte des combattants et projectiles ----------
export function packFighter(f) {
  const o = {
    idx: f.idx, x: r3(f.x), y: r3(f.y), z: r3(f.z),
    vx: r3(f.vx), vy: r3(f.vy), vz: r3(f.vz),
    yaw: r3(f.yaw), visTarget: r3(f.visTarget),
    hp: Math.round(f.hp * 10) / 10, maxHp: f.maxHp,
    guard: Math.round(f.guard * 10) / 10,
    sta: Math.round(f.sta * 10) / 10, staFail: r3(f.staFail),
    state: f.state, stateT: r3(f.stateT),
    airAtk: f.airAtk ? 1 : 0, airAtkT: r3(f.airAtkT), combo: f.combo,
    rdx: r3(f.rdx), rdz: r3(f.rdz),
    anim: f.anim, animTs: r3(f.animTs), animLoop: f.animLoop ? 1 : 0,
    animRestart: f.animRestart ? 1 : 0, animFade: r3(f.animFade), animN: f.animN, resetN: f.resetN,
    kind: f.kind, wpn: f.wpn, arch: f.arch ? 1 : 0,
    foe: f.foe || '', size: f.size ?? 1, boss: f.boss ? 1 : 0,
    team: f.team ?? 0, owner: f.owner ?? -1, kills: f.kills ?? 0,
    down: f.down ? 1 : 0, revT: r3(f.revT ?? 0), shop: f.shop ?? 0,
    phoenix: f.phoenix ? 1 : 0,
    spellCd: r3(f.spellCd ?? 0), spellMax: f.spellMax ?? 7, spellBuffT: r3(f.spellBuffT ?? 0),
  };
  // Totem de vie planté par ce combattant
  if (f.spell) o.spell = f.spell;
  if (f.shopK) o.shopK = f.shopK;
  if (f.stoneT > 0) o.stoneT = r3(f.stoneT);
  if (f.totT > 0) { o.totT = r3(f.totT); o.totX = r3(f.totX); o.totY = r3(f.totY); o.totZ = r3(f.totZ); o.totK = r3(f.totK); }
  if (f.brute) o.brute = 1;
  if (f.eliteChamp) o.eliteChamp = 1;
  // états visibles (objets) : brûlure, poison, froid, gel, discorde, rétréci, chien des enfers
  const st = (f.sBurnT > 0 ? 1 : 0) | (f.sPsn > 0 ? 2 : 0) | (f.sChill > 0 ? 4 : 0) | (f.sFrz > 0 ? 8 : 0) |
    (f.sConf > 0 ? 16 : 0) | (f.shrunk ? 32 : 0) | (f.hell ? 64 : 0);
  if (st) { o.st = st; if (f.sPsn > 0) o.psn = f.sPsn; }
  // objets des héros (affichage : icônes, transformations, lames tournoyantes…)
  if (f.items !== undefined) {
    o.items = f.items; o.tf = f.tf; o.combos = f.combos; o.orbit = f.orbit; o.minors = f.minors; o.took = f.took | 0;
    o.drunk = f.drunk ? 1 : 0;
  }
  if (f.sp !== undefined) {
    o.sp = f.sp; o.spT = r3(f.spT); o.spA = f.spA;
    o.spX = r3(f.spX); o.spZ = r3(f.spZ); o.rage = f.rage ? 1 : 0;
  }
  return o;
}

export function unpackFighter(p, prev = null) {
  const f = prev ?? {};
  const snap = !prev || prev.resetN !== p.resetN || prev.kind !== p.kind || hypot(p.x - prev.x, p.z - prev.z) > 2.6;
  f.idx = p.idx;
  f.tx = p.x; f.ty = p.y; f.tz = p.z;
  f.tyaw = p.yaw; f.tvis = p.visTarget;
  if (snap) {
    f.x = p.x; f.y = p.y; f.z = p.z;
    f.yaw = p.yaw; f.visTarget = p.visTarget;
  }
  f.vx = p.vx; f.vy = p.vy; f.vz = p.vz;
  f.hp = p.hp; f.maxHp = p.maxHp; f.guard = p.guard;
  f.sta = p.sta; f.staFail = p.staFail;
  f.state = p.state; f.stateT = p.stateT;
  f.airAtk = !!p.airAtk; f.airAtkT = p.airAtkT; f.combo = p.combo;
  f.rdx = p.rdx; f.rdz = p.rdz;
  f.anim = p.anim; f.animTs = p.animTs; f.animLoop = !!p.animLoop;
  f.animRestart = !!p.animRestart; f.animFade = p.animFade;
  f.animN = p.animN; f.resetN = p.resetN;
  f.kind = p.kind; f.wpn = p.wpn; f.arch = !!p.arch;
  f.foe = p.foe; f.size = p.size; f.boss = !!p.boss;
  f.team = p.team; f.owner = p.owner; f.kills = p.kills;
  f.down = p.down; f.revT = p.revT; f.shop = p.shop;
  f.phoenix = p.phoenix;
  f.spellCd = p.spellCd ?? 0; f.spellMax = p.spellMax ?? 7; f.spellBuffT = p.spellBuffT ?? 0;
  f.spell = p.spell ?? ''; f.shopK = p.shopK ?? 0; f.stoneT = p.stoneT ?? 0;
  f.totT = p.totT ?? 0; f.totX = p.totX ?? 0; f.totY = p.totY ?? 0; f.totZ = p.totZ ?? 0; f.totK = p.totK ?? 0;
  f.brute = p.brute ? 1 : 0;
  f.eliteChamp = p.eliteChamp ? 1 : 0;
  const st = p.st | 0;
  f.sBurnT = st & 1 ? 1 : 0; f.sPsn = st & 2 ? p.psn ?? 1 : 0; f.sChill = st & 4 ? 1 : 0; f.sFrz = st & 8 ? 1 : 0;
  f.sConf = st & 16 ? 1 : 0; f.shrunk = st & 32 ? 1 : 0; f.hell = st & 64 ? 1 : 0;
  if (p.items !== undefined) {
    f.items = p.items; f.tf = p.tf; f.combos = p.combos; f.orbit = p.orbit | 0; f.minors = p.minors | 0; f.took = p.took | 0; f.drunk = p.drunk | 0;
  }
  if (p.sp !== undefined) {
    f.sp = p.sp; f.spT = p.spT; f.spA = p.spA;
    f.spX = p.spX; f.spZ = p.spZ; f.rage = p.rage;
  } else {
    delete f.sp; delete f.spT; delete f.spA; delete f.spX; delete f.spZ; delete f.rage;
  }
  return f;
}

const packPr = (a) => [r3(a.x), r3(a.y), r3(a.z), r3(a.vx), r3(a.vy), r3(a.vz), a.k | 0, a.o | 0];
const unpackPr = (a) => ({ x: a[0], y: a[1], z: a[2], vx: a[3], vy: a[4], vz: a[5], k: a[6], o: a[7] });
// objets à ramasser (piédestaux, cœurs, éclats)
const packPk = (o) => [o.n, o.t, o.v, r3(o.x), r3(o.z), o.q | 0, o.arm | 0];
const unpackPk = (a) => ({ n: a[0], t: a[1], v: a[2], x: a[3], z: a[4], q: a[5], arm: a[6] });

// hauteur du sol (identique à DungeonSim.groundY, utilisée par l'affichage invité)
function roomGroundY(room, f) {
  let h = 0;
  const surf = room?.surf;
  if (!surf) return 0;
  for (let i = 0; i < surf.length; i++) {
    const s = surf[i];
    if (f.x > s.x0 && f.x < s.x1 && f.z > s.z0 && f.z < s.z1) {
      const sh = s.ramp ? s.h * clamp(((s.ramp === 'x' ? f.x : f.z) - s.from) / (s.to - s.from), 0, 1) : s.h;
      if (sh > h) h = sh;
    }
  }
  return h;
}

// =====================================================================
//  HÔTE COOP : exécute DungeonSim de manière autoritaire et diffuse l'état
// =====================================================================
export class CoopHost {
  constructor(sim, { sid, send, now = () => Date.now() }) {
    this.sim = sim;
    this.sid = sid;
    this.send = send;
    this.now = now;
    this.role = 'host';
    this.me = 0;
    this.tickN = 0;
    this.out = [];              // événements locaux à jouer chez l'hôte
    this.evId = 0;              // identifiant monotone d'événement
    this.evBuf = [];            // [[id, ev], ...] en attente d'acquittement invité
    this.guestHold = { mx: 0, mz: 0, blk: false, aim: 0 };   // aim : visée libre (sim.js), 0 = automatique
    this.guestActSeq = 0;       // dernier seq d'action consommé de l'invité
    this.guestActs = [];        // actions en attente à injecter dans DungeonSim
    this.guestRoomAck = -1;     // dernier roomVer confirmé par l'invité
    this.guestMapAck = -1;      // dernier mapVer confirmé par l'invité
    this.guestEvAck = 0;        // dernier evId confirmé par l'invité
    this.roomVer = 1;
    this.mapVer = sim.map ? 1 : 0;
    this.lastRoom = sim.g.room;
    this.lastRoomRef = sim.room;
    this.lastMapKey = sim.map ? `${sim.map.act}:${sim.map.currentId}:${sim.map.visited.length}` : '';
    this.lastPhase = sim.g.phase;
    this.lastPk = '';
    this.lastEquip = '';
    this.sentTick = -99;
    this.stats = { ping: 0, sent: 0, recv: 0, lastRecv: now(), stalled: false };
    this.sim.record = true;
    // premier instantané complet envoyé tout de suite (en fiable)
    this.broadcast(true);
  }

  takeEvents() { const e = this.out; this.out = []; return e; }

  receive(m) {
    if (!m || typeof m !== 'object' || m.sid !== this.sid) return;
    this.stats.recv++;
    this.stats.lastRecv = this.now();
    if (m.t === 'cp') {
      // réponse immédiate au ping de l'invité
      this.send({ t: 'cq', sid: this.sid, ts: m.ts }, false);
      return;
    }
    if (m.t === 'ci') {
      this.guestHold.mx = clampI(m.mx);
      this.guestHold.mz = clampI(m.mz);
      this.guestHold.blk = !!m.blk;
      this.guestHold.aim = Number.isInteger(m.aim) && m.aim >= 0 && m.aim <= AIM_N ? m.aim : 0;
      if (Number.isInteger(m.rAck)) this.guestRoomAck = Math.max(this.guestRoomAck, m.rAck);
      if (Number.isInteger(m.mAck)) this.guestMapAck = Math.max(this.guestMapAck, m.mAck);
      if (Number.isInteger(m.eAck)) {
        this.guestEvAck = Math.max(this.guestEvAck, m.eAck);
        while (this.evBuf.length && this.evBuf[0][0] <= this.guestEvAck) this.evBuf.shift();
      }
      if (Array.isArray(m.acts)) {
        for (const a of m.acts) {
          if (!Array.isArray(a) || !Number.isInteger(a[0]) || a[0] <= this.guestActSeq) continue;
          this.guestActSeq = a[0];
          this.guestActs.push({ press: (a[1] | 0) & 63, shop: a[2] ?? -1, map: a[3] ?? -1, evt: a[4] ?? -1 });
        }
      }
    }
  }

  // Construit l'entrée de l'invité pour cette image de simulation
  nextGuestInput() {
    const g = this.sim.g;
    if (this.guestActs.length) {
      const a = this.guestActs.shift();
      if (a.map >= 0 && g.phase === 'map') return mapInput(a.map);
      if (a.evt >= 0 && g.phase === 'event') return eventInput(a.evt);
      if (a.shop >= 0 && g.phase === 'hub') return shopInput(a.shop);
      return { mx: this.guestHold.mx, mz: this.guestHold.mz, blk: this.guestHold.blk, press: a.press, aim: this.guestHold.aim };
    }
    return { mx: this.guestHold.mx, mz: this.guestHold.mz, blk: this.guestHold.blk, press: 0, aim: this.guestHold.aim };
  }

  // Avance la simulation d'une image (1/60 s) et diffuse l'état si nécessaire
  tick(hostInput) {
    const sim = this.sim;
    this.tickN++;
    const i1 = this.nextGuestInput();
    sim.ev.length = 0;
    sim.step(hostInput, i1);
    const evs = sim.ev;
    if (evs.length) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        this.out.push(e);
        this.evBuf.push([++this.evId, e]);
      }
      if (this.evBuf.length > MAX_EV_BUF) this.evBuf.splice(0, this.evBuf.length - MAX_EV_BUF);
      sim.ev = [];
    }
    const roomChanged = sim.g.room !== this.lastRoom || sim.room !== this.lastRoomRef;
    if (roomChanged) {
      this.roomVer++;
      this.lastRoom = sim.g.room;
      this.lastRoomRef = sim.room;
    }
    const mapKey = sim.map ? `${sim.map.act}:${sim.map.currentId}:${sim.map.visited.length}` : '';
    const mapChanged = mapKey !== this.lastMapKey;
    if (mapChanged) { this.mapVer++; this.lastMapKey = mapKey; }
    // objets pris ou apparus : envoyés tout de suite
    const eq = sim.f.slice(0, sim.g.np).map((h) => h.kind + ':' + h.wpn + ':' + h.spell + ':' + h.shop + ':' + h.items).join('|');
    const pk = sim.pk ? sim.pk.map((o) => o.n).join(',') : '';
    const urgent = roomChanged || mapChanged || sim.g.phase !== this.lastPhase || pk !== this.lastPk || eq !== this.lastEquip;
    this.lastPhase = sim.g.phase;
    this.lastPk = pk;
    this.lastEquip = eq;

    const needSend = urgent || (this.tickN - this.sentTick >= (sim.g.phase === 'end' ? HEARTBEAT_EVERY : SNAP_EVERY));
    if (needSend) this.broadcast(roomChanged || mapChanged || sim.g.phase === 'end');
    return 1;
  }

  broadcast(reliable = false) {
    const sim = this.sim;
    this.sentTick = this.tickN;
    const needRoom = this.guestRoomAck < this.roomVer;
    const needMap = !!sim.map && this.guestMapAck < this.mapVer;
    const msg = {
      t: 'cs',
      sid: this.sid,
      tk: this.tickN,
      ack: this.guestActSeq,
      rVer: this.roomVer,
      mVer: this.mapVer,
      g: { ...sim.g },
      f: sim.f.map(packFighter),
      pr: sim.pr.map(packPr),
      pk: (sim.pk ?? []).map(packPk),
    };
    if (this.evBuf.length) msg.ev = this.evBuf;
    if (needRoom) msg.room = sim.room;
    if (needMap) msg.map = sim.map;
    this.send(msg, reliable || needRoom || needMap);
    this.stats.sent++;
  }
}

// =====================================================================
//  INVITÉ COOP : envoie ses entrées fiables et reconstruit une vue fluide
// =====================================================================
export class CoopGuest {
  constructor({ sid, send, unlocked = null, now = () => Date.now() }) {
    this.sid = sid;
    this.send = send;
    this.now = now;
    this.role = 'guest';
    this.me = 1;
    this.tickN = 0;
    this.actSeq = 0;
    this.actQueue = [];         // [[seq, press, shop], ...] non acquittés
    this.hostAck = 0;
    this.lastSnapTick = -1;
    this.roomVer = 0;
    this.mapVer = 0;
    this.lastEvId = 0;
    this.out = [];
    this.lastPing = 0;
    this.lastSend = -99;
    this.lastHold = { mx: 0, mz: 0, blk: false, aim: 0 };
    this.stats = { ping: 0, sent: 0, recv: 0, lastRecv: now(), stalled: false };

    // Façade compatible avec DungeonSim pour l'affichage (game.js)
    const guest = this;
    this.sim = {
      isCoopGuest: true,
      unlocked: unlocked ? unlocked.map((u) => (Array.isArray(u) ? u.filter((k) => HEROES[k]) : [])) : null,
      f: [],
      pr: [],
      pk: [],
      ev: [],
      g: { phase: 'hub', np: 2, room: 0, act: 1, roomType: 'hub', kills: 0, t: 0, clock: 0, slow: 1, slowT: 0, hitstop: 0, frame: 0,
        exitOpen: true, flagEnd: false, victory: false, endless: false, rn: 0, vault: false, vaultNext: false, pkN: 0, seen: '',
        arenaLayout: 0, arenaNext: -1, arenaQuake: 0, arenaVer: 0,
        lootKind: 'combat', mapVote0: '', mapVote1: '', eventId: '', evPick0: -1, evPick1: -1, eventLog: '' },
      room: { exit: 'z', obs: [], surf: [], traps: [], boss: false, hub: true, roomType: 'hub', act: 1, pads: [] },
      map: null,
      get heroes() { return this.f.slice(0, this.g.np); },
      get foesLeft() { let n = 0; for (let i = 0; i < this.f.length; i++) if (this.f[i].team === 1 && this.f[i].state !== 'dead') n++; return n; },
      isHero(f) { return f.idx < this.g.np; },
      canPick(i, kind) { return !this.unlocked || kind === FIRST_HERO || !!this.unlocked[i]?.includes(kind); },
      mustVoteMap(h) { return this.g.phase === 'map' && h < this.g.np && !this.g['mapVote' + h]; },
      mustPickEvent(h) { return this.g.phase === 'event' && h < this.g.np && this.f[h]?.state !== 'dead' && this.g['evPick' + h] < 0; },
      groundY(f) { return roomGroundY(this.room, f); },
      effectiveDt() { return this.g.hitstop > 0 ? 0 : DT * this.g.slow; },
      _guest: guest,
    };
  }

  get ready() { return this.lastSnapTick >= 0 && this.sim.f.length >= 2; }
  takeEvents() { const e = this.out; this.out = []; return e; }

  receive(m) {
    if (!m || typeof m !== 'object' || m.sid !== this.sid) return;
    const tNow = this.now();
    this.stats.recv++;
    this.stats.lastRecv = tNow;
    if (m.t === 'cq') {
      if (Number.isFinite(m.ts)) {
        const rtt = Math.max(0, tNow - m.ts);
        this.stats.ping = this.stats.ping ? Math.round(this.stats.ping * 0.7 + rtt * 0.3) : Math.round(rtt);
      }
      return;
    }
    if (m.t !== 'cs') return;
    if (Number.isInteger(m.ack)) {
      this.hostAck = Math.max(this.hostAck, m.ack);
      while (this.actQueue.length && this.actQueue[0][0] <= this.hostAck) this.actQueue.shift();
    }
    // ignore un instantané plus ancien (paquets UDP dans le désordre)
    if (!Number.isInteger(m.tk) || m.tk < this.lastSnapTick) return;
    this.lastSnapTick = m.tk;
    const sim = this.sim;
    let roomChanged = false;
    if (Number.isInteger(m.rVer) && m.rVer > this.roomVer && m.room) {
      this.roomVer = m.rVer;
      sim.room = m.room;
      roomChanged = true;
    }
    // carte de l'hôte : validée (types connus, nombres entiers) avant d'arriver dans l'affichage
    const map = Number.isInteger(m.mVer) && m.mVer > this.mapVer ? sanitizeMap(m.map) : null;
    if (map) {
      this.mapVer = m.mVer;
      sim.map = map;
    }
    if (m.g && typeof m.g === 'object') Object.assign(sim.g, m.g);
    if (Array.isArray(m.f)) {
      const next = [];
      for (let i = 0; i < m.f.length; i++) {
        const prev = !roomChanged && sim.f[i] && sim.f[i].kind === m.f[i].kind ? sim.f[i] : null;
        next.push(unpackFighter(m.f[i], prev));
      }
      sim.f = next;
    }
    if (Array.isArray(m.pr)) sim.pr = m.pr.map(unpackPr);
    if (Array.isArray(m.pk)) sim.pk = m.pk.map(unpackPk);
    if (Array.isArray(m.ev)) {
      for (let i = 0; i < m.ev.length; i++) {
        const item = m.ev[i];
        if (!Array.isArray(item) || !Number.isInteger(item[0]) || item[0] <= this.lastEvId) continue;
        this.lastEvId = item[0];
        this.out.push(item[1]);
      }
    }
  }

  // Enregistre l'entrée locale (touches maintenues + actions ponctuelles) et l'envoie à l'hôte
  tick(inp = NEUTRAL, { shop = -1, map = -1, evt = -1 } = {}) {
    this.tickN++;
    const mx = clampI(inp.mx), mz = clampI(inp.mz), blk = !!inp.blk, press = (inp.press | 0) & 63;
    const aim = (inp.aim | 0) >= 0 && (inp.aim | 0) <= AIM_N ? inp.aim | 0 : 0;
    const hasAct = press !== 0 || shop >= 0 || map >= 0 || evt >= 0;
    if (hasAct) {
      this.actQueue.push([++this.actSeq, press, shop, map, evt]);
      if (this.actQueue.length > MAX_ACTS) this.actQueue.shift();
    }
    const changed = hasAct || mx !== this.lastHold.mx || mz !== this.lastHold.mz || blk !== this.lastHold.blk || aim !== this.lastHold.aim;
    this.lastHold.mx = mx; this.lastHold.mz = mz; this.lastHold.blk = blk; this.lastHold.aim = aim;
    // envoi immédiat dès qu'une touche change ou qu'une action est en attente, sinon maintien à 20 Hz
    if (changed || this.actQueue.length > 0 || this.tickN - this.lastSend >= 3) {
      this.lastSend = this.tickN;
      const msg = { t: 'ci', sid: this.sid, mx, mz, blk, aim, rAck: this.roomVer, mAck: this.mapVer, eAck: this.lastEvId };
      if (this.actQueue.length) msg.acts = this.actQueue;
      // shop/map/evt sont envoyés en fiable pour ne jamais rater un clic de menu
      this.send(msg, shop >= 0 || map >= 0 || evt >= 0);

      this.stats.sent++;
    }
    const tNow = this.now();
    if (tNow - this.lastPing >= PING_MS) {
      this.lastPing = tNow;
      this.send({ t: 'cp', sid: this.sid, ts: tNow }, false);
    }
    this.stats.stalled = tNow - this.stats.lastRecv > 2000;
    return 1;
  }

  // Interpolation fluide des positions/angles et projectiles à la fréquence d'affichage (60/144 FPS)
  interpolate(dt) {
    const sim = this.sim;
    const k = Math.min(1, 1 - Math.exp(-dt * 24));
    for (let i = 0; i < sim.f.length; i++) {
      const f = sim.f[i];
      if (f.tx === undefined) continue;
      // légère avance selon la vitesse entre deux instantanés (évite l'impression de retard)
      f.tx += f.vx * dt * 0.5;
      f.tz += f.vz * dt * 0.5;
      f.x += (f.tx - f.x) * k;
      f.y += (f.ty - f.y) * k;
      f.z += (f.tz - f.z) * k;
      f.yaw = lerpAng(f.yaw, f.tyaw, k);
      f.visTarget = lerpAng(f.visTarget, f.tvis, k);
    }
    for (let i = 0; i < sim.pr.length; i++) {
      const a = sim.pr[i];
      a.x += a.vx * dt; a.y += a.vy * dt; a.z += a.vz * dt;
    }
  }
}
