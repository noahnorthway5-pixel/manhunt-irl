// The game rules. This runs on the host's phone.
const MODES = {
  default: 'Jailbreak', infected: 'Infected', freeze: 'Freeze Tag', vip: 'Protect the VIP', last: 'Last Runner'
};
const TAUNTS = ['Catch me if you can', 'Too slow!', 'Over here!', 'You will never find me'];

function createGame(opts, saved) {
  const MINUTE = opts.minute || 60000;
  const SECOND = MINUTE / 60;
  const room = saved ? { ...saved, players: new Map(saved.players.map(p => [p.id, { ...p, socketId: null }])) } : {
    code: opts.code, phase: 'lobby', players: new Map(), hostId: null,
    settings: { mode: 'default', gameMinutes: 30, pingMinutes: 5, headStartMinutes: 2, hunters: 1, pingWho: 'one',
      shrinkMinutes: 5, shrinkPercent: 15, zone: null, jail: null },
    pings: [], winner: null, endsAt: null, huntStartsAt: null, nextPingAt: null, nextShrinkAt: null,
    shrinks: 0, jail: null, vip: null
  };

  const all = () => [...room.players.values()];
  const freeRunners = () => all().filter(p => p.role === 'runner' && p.status === 'free');
  const clamp = (v, min, max, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
  const point = v => v && Math.abs(Number(v.lat)) <= 85 && Math.abs(Number(v.lng)) <= 180 ? { lat: Number(v.lat), lng: Number(v.lng) } : null;
  // Flat metres around a reference point: accurate enough for a play area
  const flat = (p, o) => ({ x: (p.lng - o.lng) * 111320 * Math.cos(o.lat * Math.PI / 180), y: (p.lat - o.lat) * 111320 });
  const distance = (a, b) => { const f = flat(a, b); return Math.hypot(f.x, f.y); };

  function hull(points) {
    const s = [...points].sort((a, b) => a.lng - b.lng || a.lat - b.lat);
    const cross = (o, a, b) => (a.lng - o.lng) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lng - o.lng);
    const half = list => {
      const out = [];
      for (const p of list) {
        while (out.length > 1 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
        out.push(p);
      }
      return out.slice(0, -1);
    };
    return [...half(s), ...half([...s].reverse())];
  }
  function circle(c, radius) {
    return Array.from({ length: 36 }, (_, i) => {
      const a = i / 36 * 2 * Math.PI;
      return { lat: c.lat + radius * Math.sin(a) / 111320, lng: c.lng + radius * Math.cos(a) / (111320 * Math.cos(c.lat * Math.PI / 180)) };
    });
  }
  function readZone(z) {
    if (!z) return null;
    if (z.type === 'circle' && point(z.center)) {
      const center = point(z.center), radius = clamp(z.radius, 50, 3000, 300);
      return { type: 'circle', center, radius, points: circle(center, radius) };
    }
    if (z.type === 'poly' && Array.isArray(z.points)) {
      const points = hull(z.points.slice(0, 40).map(point).filter(Boolean));
      if (points.length >= 3) return { type: 'poly', points };
    }
    return null;
  }
  const middle = pts => ({ lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length, lng: pts.reduce((s, p) => s + p.lng, 0) / pts.length });
  const factor = n => Math.max(0.25, 1 - n * room.settings.shrinkPercent / 100);
  function scaled(p, f) {
    const c = middle(room.settings.zone.points);
    return { lat: c.lat + (p.lat - c.lat) * f, lng: c.lng + (p.lng - c.lng) * f };
  }
  const zoneAt = n => room.settings.zone.points.map(p => scaled(p, factor(n)));

  // How far outside the area a location is, in metres (0 = inside)
  function outsideBy(loc, pts) {
    const v = pts.map(p => flat(p, loc));
    let inside = false, best = Infinity;
    for (let i = 0, j = v.length - 1; i < v.length; j = i++) {
      const a = v[i], b = v[j];
      if ((a.y > 0) !== (b.y > 0) && 0 < (b.x - a.x) * -a.y / (b.y - a.y) + a.x) inside = !inside;
      const dx = b.x - a.x, dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, Math.hypot(a.x + t * dx, a.y + t * dy));
    }
    return inside ? 0 : best;
  }

  // What one player may see. Live locations of others are never included.
  function viewFor(me) {
    const playing = room.phase === 'playing';
    const z = room.settings.zone;
    return {
      code: room.code, phase: room.phase, settings: room.settings, now: Date.now(),
      endsAt: room.endsAt, huntStartsAt: room.huntStartsAt, nextPingAt: room.nextPingAt, nextShrinkAt: room.nextShrinkAt,
      area: z ? (room.phase === 'lobby' ? z.points : zoneAt(room.shrinks)) : null,
      nextArea: playing && z && room.nextShrinkAt ? zoneAt(room.shrinks + 1) : null,
      jail: room.jail ? { ...scaled(room.jail, factor(room.shrinks)), radius: 20 } : null,
      pings: me.role === 'hunter' ? room.pings : [],
      frozen: me.role === 'runner' ? all().filter(p => p.status === 'frozen' && p.location).map(p => ({ name: p.name, ...p.location })) : [],
      paused: room.pausedAt || null,
      vip: room.vip && (me.role === 'runner' || room.phase === 'over') ? room.players.get(room.vip)?.name : null,
      winner: room.winner,
      you: { id: me.id, name: me.name, role: me.role, status: me.status, outside: !!me.outsideSince,
        host: me.id === room.hostId, tauntAt: me.tauntAt || 0 },
      players: all().map(p => ({ id: p.id, name: p.name, role: p.role, status: p.status, taunts: p.taunts || 0,
        online: !!p.socketId, host: p.id === room.hostId }))
    };
  }
  function update() {
    for (const p of all()) if (p.socketId) opts.send(p.socketId, 'state', viewFor(p));
    opts.save(room);
  }
  const announce = text => all().forEach(p => p.socketId && opts.send(p.socketId, 'notice', text));

  function end(winner) {
    room.phase = 'over';
    room.pausedAt = null;
    room.winner = winner;
    room.pings = [];
    for (const p of all()) { p.location = null; p.outsideSince = null; }
    update();
  }
  function checkWin() {
    if (room.phase !== 'playing') return;
    const free = freeRunners();
    if (room.settings.mode === 'vip' && room.players.get(room.vip).status !== 'free') return end('Hunters win!');
    if (room.settings.mode === 'last' && free.length === 1) return end(`${free[0].name} wins!`);
    if (!free.length) end('Hunters win!');
  }
  function addPing(p, kind, text) {
    if (!p.location) return false;
    room.pings = room.pings.filter(x => x.pid !== p.id);
    room.pings.push({ pid: p.id, name: p.name, kind, text, lat: p.location.lat, lng: p.location.lng, at: Date.now() });
    return true;
  }

  const actions = {
    // Anyone can hit safety stop. Only the host can resume.
    pause(me, d) {
      if (room.phase !== 'playing') return 'No game running';
      if (d.on) {
        if (room.pausedAt) return;
        room.pausedAt = Date.now();
        announce(`${me.name} paused the game`);
      } else {
        if (me.id !== room.hostId) return 'Only the host can resume';
        if (!room.pausedAt) return;
        const gap = Date.now() - room.pausedAt;
        for (const k of ['endsAt', 'huntStartsAt', 'nextPingAt', 'nextShrinkAt']) if (room[k]) room[k] += gap;
        for (const p of all()) p.outsideSince = null;
        room.pausedAt = null;
        announce('Game on!');
      }
      update();
    },
    finish(me) {
      if (me.id !== room.hostId || room.phase !== 'playing') return 'Only the host can end the game';
      end('Game ended. Check everyone is accounted for.');
    },
    settings(me, d) {
      if (me.id !== room.hostId || room.phase !== 'lobby') return 'Only the host can change this';
      const s = room.settings;
      if (Object.hasOwn(MODES, d.mode)) s.mode = d.mode;
      if (d.pingWho) s.pingWho = d.pingWho === 'all' ? 'all' : 'one';
      for (const [k, min, max] of [['gameMinutes', 5, 180], ['pingMinutes', 1, 30], ['headStartMinutes', 0, 15], ['hunters', 1, 19], ['shrinkMinutes', 0, 30], ['shrinkPercent', 5, 40]]) {
        if (k in d) s[k] = clamp(d[k], min, max, s[k]);
      }
      s.hunters = Math.round(s.hunters);
      if ('zone' in d) { s.zone = readZone(d.zone); s.jail = null; }
      if ('jail' in d) {
        const j = point(d.jail);
        if (j && (!s.zone || outsideBy(j, s.zone.points))) return 'Put the jail inside the play area';
        s.jail = j;
      }
      update();
    },
    location(me, d) {
      if (room.phase === 'over') return;
      const p = point(d);
      if (!p) return 'Bad location';
      me.location = { ...p, accuracy: clamp(d.accuracy, 0, 1000, 1000), at: Date.now() };
    },
    start(me) {
      if (me.id !== room.hostId || room.phase !== 'lobby') return 'Only the host can start';
      const s = room.settings, list = all();
      const minRunners = s.mode === 'last' || s.mode === 'vip' ? 2 : 1;
      if (list.length < s.hunters + minRunners) return `This setup needs at least ${s.hunters + minRunners} players`;
      if (!s.zone) {
        if (!me.location) return 'Set a play area, or turn on location';
        s.zone = readZone({ type: 'circle', center: me.location, radius: 300 });
      }
      [...list].sort(() => Math.random() - 0.5).forEach((p, i) => {
        Object.assign(p, { role: i < s.hunters ? 'hunter' : 'runner', status: 'free', taunts: 0, tauntAt: 0, outsideSince: null });
      });
      const runners = freeRunners();
      room.vip = s.mode === 'vip' ? runners[Math.floor(Math.random() * runners.length)].id : null;
      room.jail = s.mode === 'default' ? (s.jail || middle(s.zone.points)) : null;
      const now = Date.now();
      Object.assign(room, { phase: 'playing', winner: null, pings: [], shrinks: 0,
        huntStartsAt: now + s.headStartMinutes * MINUTE, endsAt: now + s.gameMinutes * MINUTE,
        nextPingAt: now + s.pingMinutes * MINUTE, nextShrinkAt: s.shrinkMinutes ? now + s.shrinkMinutes * MINUTE : null });
      update();
    },
    tagged(me) {
      if (room.pausedAt) return 'The game is paused';
      if (room.phase !== 'playing' || me.role !== 'runner' || me.status !== 'free') return 'You cannot be tagged right now';
      if (Date.now() < room.huntStartsAt) return 'Head start is still going';
      const mode = room.settings.mode;
      room.pings = room.pings.filter(x => x.pid !== me.id);
      if (mode === 'infected') { me.role = 'hunter'; announce(`${me.name} is now a hunter`); }
      else if (mode === 'default') { me.status = 'jailed'; announce(`${me.name} was sent to jail`); }
      else if (mode === 'freeze') { me.status = 'frozen'; announce(`${me.name} is frozen`); }
      else { me.status = 'out'; announce(`${me.name} is out`); }
      update();
      checkWin();
    },
    rescue(me) {
      if (room.pausedAt) return 'The game is paused';
      const mode = room.settings.mode;
      if (room.phase !== 'playing' || (mode !== 'default' && mode !== 'freeze')) return 'No rescues in this mode';
      if (me.role !== 'runner' || me.status !== 'free') return 'Only a free runner can rescue';
      const loc = me.location;
      if (!loc || Date.now() - loc.at > 30000) return 'Waiting for your GPS';
      const slack = Math.min(loc.accuracy, 30);
      let saved;
      if (mode === 'default') {
        const away = distance(loc, scaled(room.jail, factor(room.shrinks)));
        if (away > 20 + slack) return `Get closer to the jail (${Math.round(away)} m away)`;
        saved = all().filter(p => p.status === 'jailed');
        if (!saved.length) return 'Nobody is in jail';
      } else {
        saved = all().filter(p => p.status === 'frozen' && p.location && distance(loc, p.location) <= 15 + slack);
        if (!saved.length) return 'No frozen runner close enough';
      }
      saved.forEach(p => { p.status = 'free'; });
      announce(`${me.name} rescued ${saved.map(p => p.name).join(', ')}`);
      update();
    },
    taunt(me, d) {
      if (room.pausedAt) return 'The game is paused';
      if (room.phase !== 'playing' || me.role !== 'runner' || me.status !== 'free') return 'Only free runners can taunt';
      if (Date.now() - me.tauntAt < 60 * SECOND) return 'Taunt is still recharging';
      if (!me.location || Date.now() - me.location.at > 30000) return 'Waiting for your GPS';
      const text = TAUNTS[d.index] || TAUNTS[0];
      addPing(me, 'taunt', text);
      me.tauntAt = Date.now();
      me.taunts++;
      announce(`${me.name}: "${text}"`);
      update();
    },
    lobby(me) {
      if (me.id !== room.hostId) return 'Only the host can do that';
      Object.assign(room, { phase: 'lobby', winner: null, jail: null, vip: null, pings: [], shrinks: 0 });
      for (const p of all()) Object.assign(p, { role: 'runner', status: 'free', outsideSince: null });
      update();
    }
  };

  function handle(conn, event, data = {}) {
    let me = all().find(p => p.socketId === conn);
    if (event === 'join') {
      if (!data.secret) return 'Missing player key';
      me = all().find(p => p.secret === data.secret);
      if (!me) {
        if (room.phase !== 'lobby') return 'That game already started';
        if (room.players.size >= 20) return 'That game is full';
        me = { id: Math.random().toString(36).slice(2, 10), secret: String(data.secret),
          name: String(data.name || '').trim().slice(0, 16) || 'Player', role: 'runner', status: 'free', location: null };
        room.players.set(me.id, me);
        if (!room.hostId) room.hostId = me.id;
      }
      me.socketId = conn;
      update();
      return;
    }
    if (!me) return 'Join the game first';
    return Object.hasOwn(actions, event) ? actions[event](me, data || {}) : undefined;
  }

  function drop(conn) {
    for (const p of all()) if (p.socketId === conn) p.socketId = null;
    update();
  }

  function step() {
    if (room.phase !== 'playing' || room.pausedAt) return;
    const now = Date.now();
    if (now >= room.endsAt) return end(room.settings.mode === 'last' ? 'Surviving runners win!' : 'Runners win!');
    let changed = false;
    if (room.nextShrinkAt && now >= room.nextShrinkAt) {
      room.shrinks++;
      room.nextShrinkAt = factor(room.shrinks) > 0.25 ? now + room.settings.shrinkMinutes * MINUTE : null;
      announce('The play area shrank!');
      changed = true;
    }
    if (now >= room.nextPingAt) {
      room.nextPingAt = now + room.settings.pingMinutes * MINUTE;
      let targets = freeRunners().filter(p => p.location);
      if (room.settings.pingWho === 'one' && targets.length) targets = [targets[Math.floor(Math.random() * targets.length)]];
      room.pings = [];
      targets.forEach(p => addPing(p, 'ping'));
      announce(targets.length ? 'Location ping!' : 'Ping: no runner location available');
      changed = true;
    }
    const zone = zoneAt(room.shrinks);
    for (const p of all()) {
      if (!p.location || p.status !== 'free') { if (p.outsideSince) { p.outsideSince = null; changed = true; } continue; }
      const out = outsideBy(p.location, zone) > Math.min(p.location.accuracy, 25);
      if (out !== !!p.outsideSince) { p.outsideSince = out ? now : null; p.exposedAt = 0; changed = true; }
      // Runners who stay outside for 30 seconds are shown to the hunters
      if (out && p.role === 'runner' && now - p.outsideSince >= 30 * SECOND && now - p.exposedAt >= 15 * SECOND) {
        p.exposedAt = now;
        addPing(p, 'out', 'Out of bounds');
        changed = true;
      }
    }
    if (changed) update();
  }

  return { handle, drop, step, room };
}
if (typeof module !== 'undefined') module.exports = createGame;
