// =====================================================================
//  Rollback netcode (façon GGPO) au-dessus de Sim.
//
//  Chaque joueur applique TOUT DE SUITE ses propres touches (avec un tout petit délai
//  fixe, `delay` images) et PRÉDIT celles des autres (même déplacement, pas de
//  nouvelle touche pressée). De 2 à 4 joueurs (donjon) : chacun envoie ses entrées à tous. Quand la vraie entrée arrive et diffère de la prédiction,
//  on revient à l'image concernée et on re-simule jusqu'à maintenant. Résultat : aucun
//  retard sur ses propres actions, quelle que soit la latence.
//
//  Ce module ne connaît ni le DOM ni le réseau : il reçoit des messages (receive) et en
//  produit via la fonction `send(msg, reliable)` fournie. Il fonctionne aussi bien sur un
//  canal fiable (WebSocket) que non fiable/désordonné (WebRTC DataChannel) : chaque
//  paquet répète les dernières entrées pas encore acquittées.
//
//  Désynchronisation : toutes les CHECK_EVERY images, on compare une empreinte de l'état
//  (devenu définitif). En cas de différence, l'hôte (joueur 0) renvoie sa sauvegarde à l'invité
//  concerné, qui la charge puis re-simule : la partie continue sans coupure.
//
//  Messages : { t: 'ri', p: expéditeur, e: époque, f, i, a, k, h } (entrées) et { t: 'rs', p, e, dst, k, s }
//  (resynchronisation). L'époque change quand l'hôte relance la session (joueur parti, nouvel état) :
//  les paquets d'une autre époque sont ignorés.
// =====================================================================
import { NEUTRAL, hashState } from './sim.js';

export const CHECK_EVERY = 30;
const MAX_PACKET = 24;       // entrées envoyées par paquet (redondance contre la perte)
const KEEP = 180;            // images d'historique conservées pour les entrées

// entrée : déplacement, blocage, touches pressées et visée libre (aim : 0 à 256, voir sim.js)
const same = (a, b) => a.mx === b.mx && a.mz === b.mz && a.blk === b.blk && a.press === b.press && (a.aim | 0) === (b.aim | 0);
const enc = (i) => [i.mx, i.mz, (i.blk ? 1 : 0) | (i.press << 1) | ((i.aim | 0) << 6)];
const dec = (a) => ({ mx: a[0] | 0, mz: a[1] | 0, blk: (a[2] & 1) === 1, press: (a[2] >> 1) & 31, aim: (a[2] >> 6) & 511 });
const clampI = (v) => Math.max(-127, Math.min(127, v | 0));
function clean(i) { const aim = i.aim | 0; return { mx: clampI(i.mx), mz: clampI(i.mz), blk: !!i.blk, press: i.press & 31, aim: aim >= 0 && aim <= 256 ? aim : 0 }; }

// signature d'un événement pour ne pas le rejouer après une correction
function sig(e) {
  const k = e[0];
  return k === 'sfx' || k === 'pop' || k === 'announce' ? k + ':' + e[1] : k === 'fx' ? k + ':' + e[1] + e[2] : k;
}

export class Rollback {
  // opts : me (indice de ce joueur), n (nombre de joueurs), send(msg, reliable), delay (images),
  // maxPred (images), onDesync(info), gone (joueurs partis : entrée neutre, jamais attendus), epoch
  constructor(sim, { me, n = 2, send, delay = 2, maxPred = 10, onDesync = null, keep = KEEP, gone = [], epoch = 0 }) {
    this.sim = sim; this.me = me; this.n = n; this.send = send; this.epoch = epoch;
    this.keep = keep; this.delay = delay; this.maxPred = maxPred; this.onDesync = onDesync;
    this.gone = new Set(gone);
    this.inputs = Array.from({ length: n }, () => new Map());   // [joueur] : images -> entrée connue (définitive)
    this.used = new Map();                  // images -> entrées des autres PRÉDITES utilisées ([joueur] ou null)
    this.snaps = new Map();                 // images -> état au début de l'image
    this.checks = new Map();                // images de contrôle -> empreinte
    this.checkSnaps = new Map();            // images de contrôle -> sauvegarde (resynchronisation)
    this.peerChecks = Array.from({ length: n }, () => new Map());
    this.peerCheckDone = Array(n).fill(-1); // dernière empreinte de chaque joueur déjà comparée
    this.played = [];                       // événements déjà joués (déduplication)
    this.out = [];                          // événements à jouer maintenant
    const f0 = sim.g.frame;                 // image de départ (0, ou celle de l'état repris)
    this.confirmed = Array(n).fill(f0 + delay - 1);   // toutes les entrées du joueur j <= cette image sont connues
    this.confirmedRem = f0 + delay - 1;     // le minimum, pour les autres joueurs encore là
    this.lastRem = Array.from({ length: n }, () => NEUTRAL);
    this.peerAck = Array(n).fill(f0 + delay - 1);   // dernière de nos images que le joueur j possède
    this.rbFrame = null;
    this.nextCheck = (Math.floor(f0 / CHECK_EVERY) + 1) * CHECK_EVERY;
    this.stats = { rollbacks: 0, maxDepth: 0, resimFrames: 0, stalls: 0, desyncs: 0, resyncs: 0, sent: 0, received: 0 };
    // les `delay` premières images sont forcément neutres pour tout le monde
    for (let f = f0; f < f0 + delay; f++) for (const m of this.inputs) m.set(f, NEUTRAL);
    this.localScheduled = f0 + delay - 1;
    this.sim.record = true;
  }

  get frame() { return this.sim.g.frame; }
  // (à deux) l'autre joueur
  get rem() { return this.n === 2 ? 1 - this.me : -1; }
  takeEvents() { const e = this.out; this.out = []; return e; }
  others() { const o = []; for (let j = 0; j < this.n; j++) if (j !== this.me && !this.gone.has(j)) o.push(j); return o; }

  // Entrée du joueur j pour l'image k : la vraie si on l'a, sinon on prolonge son dernier déplacement.
  remoteInput(k, j = this.rem) {
    const known = this.inputs[j].get(k);
    if (known) return known;
    const l = this.lastRem[j];
    return { mx: l.mx, mz: l.mz, blk: l.blk, press: 0, aim: l.aim | 0 };
  }

  stepFrame(k, resim) {
    const sim = this.sim;
    this.snaps.set(k, sim.save());
    const all = [], guess = [];
    let guessed = false;
    for (let j = 0; j < this.n; j++) {
      if (j === this.me) { all.push(this.inputs[j].get(k) ?? NEUTRAL); guess.push(null); continue; }
      if (this.gone.has(j)) { all.push(NEUTRAL); guess.push(null); continue; }
      const known = this.inputs[j].get(k);
      const inp = known ?? this.remoteInput(k, j);
      all.push(inp); guess.push(known ? null : inp);
      if (!known) guessed = true;
    }
    if (guessed) this.used.set(k, guess); else this.used.delete(k);
    sim.ev.length = 0;
    sim.step(...all);
    const evs = sim.ev; sim.ev = [];
    for (const e of evs) {
      const s = sig(e);
      if (resim) {
        const m = this.played.find((p) => !p.used && p.sig === s && Math.abs(p.frame - k) <= 10);
        if (m) { m.used = true; continue; }
        this.played.push({ frame: k, sig: s, used: true });
      } else this.played.push({ frame: k, sig: s, used: false });
      this.out.push(e);
    }
  }

  // À appeler une fois par image de 1/60 s avec l'entrée locale courante.
  // Retourne le nombre d'images simulées (0 si on attend un autre joueur).
  tick(local) {
    const sim = this.sim;
    let c = sim.g.frame;

    // 1. envoyer d'abord (même à l'arrêt, pour que les autres reçoivent nos entrées)
    if (this.localScheduled < c + this.delay && c - this.confirmedRem <= this.maxPred) {
      this.localScheduled++;
      this.inputs[this.me].set(this.localScheduled, clean(local));
    }
    this.sendPacket();

    // 2. correction : retour à la première image mal prédite puis re-simulation
    if (this.rbFrame !== null) {
      const from = this.rbFrame, snap = this.snaps.get(from);
      this.rbFrame = null;
      if (snap) {
        sim.load(snap);
        this.stats.rollbacks++;
        this.stats.maxDepth = Math.max(this.stats.maxDepth, c - from);
        this.stats.resimFrames += c - from;
        for (let k = from; k < c; k++) this.stepFrame(k, true);
      }
    }
    this.checkpoints();

    // 3. attendre si un autre joueur est trop en retard (trop d'images prédites)
    if (c - this.confirmedRem > this.maxPred) { this.stats.stalls++; this.prune(); return 0; }
    this.stepFrame(c, false);
    this.checkpoints();
    this.prune();
    return 1;
  }

  // ---------------- réseau ----------------
  sendPacket() {
    let from = Infinity;
    for (const j of this.others()) from = Math.min(from, this.peerAck[j] + 1);
    const to = this.localScheduled;
    if (from === Infinity) from = to;
    const lo = Math.max(from, to - MAX_PACKET + 1);
    const list = [];
    for (let f = lo; f <= to; f++) list.push(enc(this.inputs[this.me].get(f) ?? NEUTRAL));
    // a : pour chaque joueur, ses entrées que l'on possède déjà (acquittement)
    const msg = { t: 'ri', p: this.me, e: this.epoch, f: lo, i: list, a: this.n === 2 ? this.confirmed[this.rem] : this.confirmed.slice() };
    const ck = this.latestCheck();
    if (ck) { msg.k = ck[0]; msg.h = ck[1]; }
    this.send(msg, false);
    this.stats.sent++;
  }

  latestCheck() {
    let best = null;
    for (const [f, h] of this.checks) if (!best || f > best[0]) best = [f, h];
    return best;
  }

  // expéditeur d'un message : son champ p (à deux, l'autre joueur s'il manque)
  senderOf(m) {
    const p = m.p === undefined && this.n === 2 ? this.rem : m.p;
    return Number.isInteger(p) && p >= 0 && p < this.n && p !== this.me ? p : -1;
  }

  receive(m) {
    if (!m || typeof m !== 'object' || (m.e ?? 0) !== this.epoch) return;
    const p = this.senderOf(m);
    if (p < 0 || this.gone.has(p)) return;
    this.stats.received++;
    if (m.t === 'ri') this.receiveInputs(m, p);
    else if (m.t === 'rs') this.receiveResync(m, p);
  }

  receiveInputs(m, p) {
    if (!Array.isArray(m.i) || !Number.isInteger(m.f)) return;
    const ack = Array.isArray(m.a) ? m.a[this.me] : m.a;
    if (Number.isInteger(ack)) this.peerAck[p] = Math.max(this.peerAck[p], ack);
    const c = this.sim.g.frame, mine = this.inputs[p];
    m.i.slice(0, MAX_PACKET).forEach((raw, n) => {
      const f = m.f + n;
      if (!Array.isArray(raw) || f <= this.confirmed[p]) return;   // déjà connue (ou paquet en double)
      if (f > c + 600) return;                   // absurde : ignoré
      const inp = clean(dec(raw));
      if (mine.has(f)) return;
      mine.set(f, inp);
      if (f < c) {
        const guess = this.used.get(f)?.[p];
        if (guess && !same(guess, inp) && (this.rbFrame === null || f < this.rbFrame)) this.rbFrame = f;
      }
    });
    while (mine.has(this.confirmed[p] + 1)) {
      this.confirmed[p]++;
      this.lastRem[p] = mine.get(this.confirmed[p]);
    }
    this.updateConfirmed();
    if (Number.isInteger(m.k) && Number.isInteger(m.h) && m.k > this.peerCheckDone[p]) this.peerChecks[p].set(m.k, m.h);
  }

  updateConfirmed() {
    let c = Infinity;
    for (const j of this.others()) c = Math.min(c, this.confirmed[j]);
    this.confirmedRem = c === Infinity ? this.localScheduled : c;
  }

  // Le joueur j est parti : ses entrées deviennent neutres (à partir de l'état que l'hôte fera suivre).
  drop(j) { this.gone.add(j); this.updateConfirmed(); }

  // Empreintes de contrôle : l'état au début de l'image k est définitif quand toutes les
  // entrées < k sont connues de tous (confirmedRem >= k-1 et pas de rollback en attente).
  // L'hôte compare son empreinte à celle de chaque invité ; un invité, seulement à celle de l'hôte.
  checkpoints() {
    const c = this.sim.g.frame;
    while (this.nextCheck < c && this.nextCheck - 1 <= this.confirmedRem && this.rbFrame === null) {
      const k = this.nextCheck, snap = this.snaps.get(k);
      if (!snap) { this.nextCheck += CHECK_EVERY; continue; }
      this.checks.set(k, hashState(snap));
      this.checkSnaps.set(k, snap);
      for (const old of [...this.checks.keys()]) if (old < k - CHECK_EVERY * 6) { this.checks.delete(old); this.checkSnaps.delete(old); }
      this.nextCheck += CHECK_EVERY;
    }
    for (let j = 0; j < this.n; j++) {
      if (j === this.me) continue;
      const pc = this.peerChecks[j];
      if (this.me !== 0 && j !== 0) { pc.clear(); continue; }
      for (const [k, h] of pc) {
        const mine = this.checks.get(k);
        if (mine === undefined) { if (k < this.nextCheck - CHECK_EVERY * 6) pc.delete(k); continue; }
        pc.delete(k);
        this.peerCheckDone[j] = Math.max(this.peerCheckDone[j], k);
        if (mine !== h) this.desync(k, j);
      }
    }
  }

  desync(k, j) {
    this.stats.desyncs++;
    this.onDesync?.({ frame: k, me: this.me, peer: j });
    if (this.me === 0 && this.checkSnaps.has(k)) {
      // l'hôte fait foi : il renvoie sa sauvegarde à cet invité (canal fiable)
      this.send({ t: 'rs', p: 0, e: this.epoch, dst: j, k, s: this.checkSnaps.get(k) }, true);
    }
  }

  receiveResync(m, p) {
    if (this.me === 0 || p !== 0 || (m.dst !== undefined && m.dst !== this.me)) return;
    if (!Number.isInteger(m.k) || !m.s || !m.s.f || !m.s.g) return;
    const c = this.sim.g.frame;
    if (m.k > c) return;
    this.stats.resyncs++;
    this.snaps.set(m.k, m.s);
    this.checkSnaps.set(m.k, m.s);
    this.checks.set(m.k, hashState(m.s));
    for (const f of [...this.checks.keys()]) if (f > m.k) this.checks.delete(f);   // périmées : recalculées après la re-simulation
    this.nextCheck = m.k + CHECK_EVERY;
    this.rbFrame = this.rbFrame === null ? m.k : Math.min(this.rbFrame, m.k);
  }

  prune() {
    const c = this.sim.g.frame, keepFrom = Math.min(c, this.confirmedRem) - 2;
    for (const k of this.snaps.keys()) if (k < keepFrom && !this.checkSnaps.has(k)) this.snaps.delete(k);
    for (const k of this.used.keys()) if (k < keepFrom) this.used.delete(k);
    for (const p of this.inputs) for (const k of p.keys()) if (k < c - this.keep) p.delete(k);
    if (this.played.length > 400 || (this.played.length && this.played[0].frame < c - 90))
      this.played = this.played.filter((p) => p.frame >= c - 90);
  }
}
