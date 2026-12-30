// The whole game. It runs on the host's phone.
function createGame(opts, saved) {
const JAIL_RADIUS_M = 20;
// 60000 ms = 1 minute. Only changed for testing.
const MINUTE = opts.minute || 60000;

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function distanceM(a, b) {
  const rad = d => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

// What one player is allowed to see. Other players' locations are never included.
function viewFor(room, player) {
  return {
    code: room.code,
    phase: room.phase,
    settings: room.settings,
    jail: room.jail,
    now: Date.now(),
    endsAt: room.endsAt,
    huntStartsAt: room.huntStartsAt,
    nextPingAt: room.nextPingAt,
    pings: player.role === 'hunter' ? room.pings : [],
    winner: room.winner,
    you: { id: player.id, name: player.name, role: player.role, jailed: player.jailed, host: player.id === room.hostId },
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, role: p.role, jailed: p.jailed, online: !!p.socketId, host: p.id === room.hostId
    }))
  };
}

function update(room) {
  for (const p of room.players.values()) {
    if (p.socketId) opts.send(p.socketId, 'state', viewFor(room, p));
  }
  opts.save(room);
}

function announce(room, text) {
  for (const p of room.players.values()) {
    if (p.socketId) opts.send(p.socketId, 'notice', text);
  }
}

function endGame(room, winner) {
  room.phase = 'over';
  room.winner = winner;
  room.pings = [];
  for (const p of room.players.values()) p.location = null;
  update(room);
}

function checkWin(room) {
  if (room.phase !== 'playing') return;
  const freeRunners = [...room.players.values()].filter(p => p.role === 'runner' && !p.jailed);
  if (freeRunners.length === 0) endGame(room, 'Hunters');
}

function ping(room) {
  let targets = [...room.players.values()].filter(p => p.role === 'runner' && !p.jailed && p.location);
  if (room.settings.pingWho === 'one' && targets.length) {
    targets = [targets[Math.floor(Math.random() * targets.length)]];
  }
  room.pings = targets.map(p => ({
    name: p.name, lat: p.location.lat, lng: p.location.lng, at: p.location.at
  }));
  announce(room, targets.length ? 'Location ping!' : 'Ping: no runner location available');
}

const room = saved ? { ...saved, players: new Map(saved.players.map(p => [p.id, { ...p, socketId: null }])) } : {
  code: opts.code, phase: 'lobby', players: new Map(), hostId: null,
  settings: { mode: 'default', gameMinutes: 30, pingMinutes: 5, headStartMinutes: 2, hunters: 1, pingWho: 'one' },
  jail: null, pings: [], winner: null, endsAt: null, huntStartsAt: null, nextPingAt: null
};

function handle(conn, event, data = {}) {
  let player = [...room.players.values()].find(p => p.socketId === conn);
  if (event === 'join') {
    if (!data.secret) return 'Missing player key';
    let p = [...room.players.values()].find(x => x.secret === data.secret);
    if (!p) {
      if (room.phase !== 'lobby') return 'That game already started';
      if (room.players.size >= 20) return 'That game is full';
      p = {
        id: Math.random().toString(36).slice(2, 10), secret: String(data.secret),
        name: String(data.name || '').trim().slice(0, 16) || 'Player',
        role: 'runner', jailed: false, location: null, socketId: null
      };
      room.players.set(p.id, p);
      if (!room.hostId) room.hostId = p.id;
    }
    p.socketId = conn;
    update(room);
    return;
  }
  if (!player) return 'Join the game first';
  const handlers = {};
  const on = (name, fn) => { handlers[name] = fn; };
  on('settings', data => {
    if (!room || player.id !== room.hostId || room.phase !== 'lobby') return 'Only the host can change this';
    const s = room.settings;
    s.mode = data.mode === 'infected' ? 'infected' : 'default';
    s.pingWho = data.pingWho === 'all' ? 'all' : 'one';
    s.gameMinutes = clamp(data.gameMinutes, 5, 180, s.gameMinutes);
    s.pingMinutes = clamp(data.pingMinutes, 1, 30, s.pingMinutes);
    s.headStartMinutes = clamp(data.headStartMinutes, 0, 15, s.headStartMinutes);
    s.hunters = Math.round(clamp(data.hunters, 1, 20, s.hunters));
    update(room);
  });

  on('location', data => {
    if (!room || room.phase === 'over') return;
    const lat = Number(data.lat), lng = Number(data.lng);
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return 'Bad location';
    player.location = { lat, lng, accuracy: clamp(data.accuracy, 0, 1000, 1000), at: Date.now() };
  });

  on('start', () => {
    if (!room || player.id !== room.hostId || room.phase !== 'lobby') return 'Only the host can start';
    const list = [...room.players.values()];
    if (list.length < 2) return 'Need at least 2 players';
    if (room.settings.hunters >= list.length) return 'Need at least 1 runner: lower the hunter count';
    if (room.settings.mode === 'default') {
      if (!player.location) return 'Turn on location first: the jail goes where you are standing';
      room.jail = { lat: player.location.lat, lng: player.location.lng, radius: JAIL_RADIUS_M };
    } else {
      room.jail = null;
    }
    const shuffled = [...list].sort(() => Math.random() - 0.5);
    shuffled.forEach((p, i) => {
      p.role = i < room.settings.hunters ? 'hunter' : 'runner';
      p.jailed = false;
    });
    const now = Date.now();
    room.phase = 'playing';
    room.winner = null;
    room.pings = [];
    room.huntStartsAt = now + room.settings.headStartMinutes * MINUTE;
    room.endsAt = now + room.settings.gameMinutes * MINUTE;
    room.nextPingAt = now + room.settings.pingMinutes * MINUTE;
    update(room);
  });

  on('tagged', () => {
    if (!room || room.phase !== 'playing') return 'No game running';
    if (player.role !== 'runner' || player.jailed) return 'You cannot be tagged right now';
    if (Date.now() < room.huntStartsAt) return 'Head start is still going';
    if (room.settings.mode === 'infected') {
      player.role = 'hunter';
      announce(room, `${player.name} is now a hunter`);
    } else {
      player.jailed = true;
      announce(room, `${player.name} was sent to jail`);
    }
    room.pings = room.pings.filter(x => x.name !== player.name);
    update(room);
    checkWin(room);
  });

  on('rescue', () => {
    if (!room || room.phase !== 'playing' || !room.jail) return 'No jail in this game';
    if (player.role !== 'runner' || player.jailed) return 'Only a free runner can do a rescue';
    const loc = player.location;
    if (!loc || Date.now() - loc.at > 30000) return 'Waiting for your GPS';
    const slack = Math.min(loc.accuracy, 30);
    const away = distanceM(loc, room.jail);
    if (away > room.jail.radius + slack) return `Get closer to the jail (${Math.round(away)} m away)`;
    const jailed = [...room.players.values()].filter(p => p.jailed);
    if (!jailed.length) return 'Nobody is in jail';
    jailed.forEach(p => { p.jailed = false; });
    announce(room, `${player.name} broke everyone out of jail!`);
    update(room);
  });

  on('lobby', () => {
    if (!room || player.id !== room.hostId) return 'Only the host can do that';
    room.phase = 'lobby';
    room.winner = null;
    room.jail = null;
    room.pings = [];
    for (const p of room.players.values()) { p.role = 'runner'; p.jailed = false; }
    update(room);
  });

  return handlers[event] ? handlers[event](data) : undefined;
}

function drop(conn) {
  for (const p of room.players.values()) if (p.socketId === conn) p.socketId = null;
  update(room);
}

function step() {
  if (room.phase !== 'playing') return;
  const now = Date.now();
  if (now >= room.endsAt) return endGame(room, 'Runners');
  if (now >= room.nextPingAt) {
    room.nextPingAt = now + room.settings.pingMinutes * MINUTE;
    ping(room);
    update(room);
  }
}

return { handle, drop, step, room };
}
if (typeof module !== 'undefined') module.exports = createGame;
