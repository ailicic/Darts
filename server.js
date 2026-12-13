const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');

// ── App version (matches the Docker image tag from versions.txt) ─────────────
// Allow an explicit override via APP_VERSION, otherwise fall back to the
// versions.txt file that drives the image tag, then to 'dev'.
const APP_VERSION = (() => {
  if (process.env.APP_VERSION) return process.env.APP_VERSION.trim();
  try {
    return fs.readFileSync(path.join(__dirname, 'versions.txt'), 'utf8').trim();
  } catch {
    return 'dev';
  }
})();

const { GAME_MODES, getModeHandler, computeStats } = require('./gameLogic');
const {
  httpRequestDuration,
  httpRequestTotal,
  activeGames,
  activePlayers,
  gameWinsTotal,
  dartsThrown,
  socketConnections,
  register,
} = require('./metrics');
const { initDb, loadWins, saveWin, loadResults, saveResult } = require('./db');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Prometheus metrics middleware ──────────────────────────────────────────────
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = (Date.now() - start) / 1000;
    const route = req.route?.path || req.path;
    httpRequestDuration.labels(req.method, route, res.statusCode).observe(duration);
    httpRequestTotal.labels(req.method, route, res.statusCode).inc();
  });
  next();
});

// ── In-memory game store ──────────────────────────────────────────────────────
const games = {};

// ── In-memory caches (loaded from DB on startup) ─────────────────────────────
let wins = [];
let results = [];

// ── Helper: sanitize a player name ──────────────────────────────────────────
function sanitizeName(name) {
  return String(name || '').trim().slice(0, 30).replace(/[<>"']/g, '');
}

// ── Helper: rank players at end of game ──────────────────────────────────────
function computePlacements(players, winnerId, gameMode) {
  const mode = gameMode || GAME_MODES.CUT_THROAT;
  const winner = players.find((p) => p.id === winnerId);
  const others = players.filter((p) => p.id !== winnerId);

  // Sort non-winner players by their standing in the game mode
  if (mode === GAME_MODES.X501 || mode === GAME_MODES.X301) {
    // Lower remaining score is better
    others.sort((a, b) => a.score - b.score);
  } else if (mode === GAME_MODES.ATW) {
    // More targets hit is better
    others.sort((a, b) => b.score - a.score);
  } else if (mode === GAME_MODES.CRICKET) {
    // Higher score is better in standard cricket
    others.sort((a, b) => b.score - a.score);
  } else {
    // Cut Throat: lower score is better
    others.sort((a, b) => a.score - b.score);
  }

  return [winner, ...others].map((p, i) => ({ name: p.name, rank: i + 1 }));
}

function isX01Mode(gameMode) {
  return gameMode === GAME_MODES.X501 || gameMode === GAME_MODES.X301;
}

// ── Helper: build a fresh in-memory game ─────────────────────────────────────
function createGame(playerNames, gameMode) {
  const handler = getModeHandler(gameMode);
  const game = {
    id: uuidv4(),
    gameMode,
    players: playerNames.map((name) => handler.createPlayer(uuidv4(), name)),
    currentPlayerIndex: 0,
    dartsThrown: 0,
    turnHistory: [],
    currentTurnThrows: [],
    claimedPlayerIds: new Set(),
    gameOver: false,
    winnerId: null,
    rematchId: null,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
  };
  games[game.id] = game;
  updateGauges();
  return game;
}

// ── Helper: restore player state from a throw snapshot ──────────────────────
function restoreSnapshot(game, snapshot) {
  snapshot.forEach((saved) => {
    const player = game.players.find((p) => p.id === saved.id);
    if (!player) return;
    player.marks = { ...saved.marks };
    player.score = saved.score;
    if (saved.targetIndex !== undefined) {
      player.targetIndex = saved.targetIndex;
    }
  });
}

// ── Helper: keep Prometheus gauges in sync with the game store ──────────────
function updateGauges() {
  const live = Object.values(games).filter((g) => !g.gameOver);
  activeGames.set(live.length);
  activePlayers.set(live.reduce((sum, g) => sum + g.players.length, 0));
}

// ── Helper: broadcast the new state to the room and reply ───────────────────
function sendUpdate(game, res) {
  game.lastActivityAt = Date.now();
  const state = gameState(game);
  io.to(game.id).emit('gameUpdate', state);
  return res.json(state);
}

// ── Game cleanup: drop finished / abandoned games from memory ───────────────
const FINISHED_GAME_TTL_MS = 60 * 60 * 1000;      // 1h after last activity
const IDLE_GAME_TTL_MS = 12 * 60 * 60 * 1000;     // 12h without activity

function cleanupGames(now = Date.now()) {
  let removed = 0;
  Object.values(games).forEach((g) => {
    const idle = now - (g.lastActivityAt || g.createdAt);
    const done = g.gameOver || g.rematchId;
    if ((done && idle > FINISHED_GAME_TTL_MS) || idle > IDLE_GAME_TTL_MS) {
      delete games[g.id];
      removed += 1;
    }
  });
  if (removed) updateGauges();
  return removed;
}

const cleanupTimer = setInterval(cleanupGames, 10 * 60 * 1000);
cleanupTimer.unref();

async function finishGame(game, winnerId) {
  game.gameOver = true;
  game.winnerId = winnerId;
  updateGauges();
  await recordGameWin(game, winnerId, game.gameMode);
}

async function recordGameWin(game, winnerId, gameMode) {
  const winner = game.players.find((p) => p.id === winnerId);
  if (!winner) return;

  const now = new Date().toISOString();
  const placements = computePlacements(game.players, winnerId, gameMode);
  const finalPlacements = game.players.length >= 3 ? placements : null;

  // A database outage must not break the game for the players: log and
  // keep the result in memory so the scoreboard still shows it.
  try {
    await saveWin(winner.name, now);
    await saveResult(game.players.map((p) => p.name), winner.name, gameMode, finalPlacements, now);
  } catch (err) {
    console.error('Failed to persist game result:', err.message);
  }

  wins.push({ playerName: winner.name, date: now });
  results.push({
    players: game.players.map((p) => p.name),
    winner: winner.name,
    gameMode,
    placements: finalPlacements,
    date: now,
  });

  gameWinsTotal.labels(winner.name).inc();
}

// ── REST API ──────────────────────────────────────────────────────────────────

app.post('/api/games', (req, res) => {
  const { playerNames, gameMode: rawMode } = req.body;

  if (!Array.isArray(playerNames) || playerNames.length < 2) {
    return res.status(400).json({ error: 'At least 2 players are required.' });
  }
  if (playerNames.length > 8) {
    return res.status(400).json({ error: 'Maximum 8 players are supported.' });
  }

  const validModes = Object.values(GAME_MODES);
  const gameMode = validModes.includes(rawMode) ? rawMode : GAME_MODES.CUT_THROAT;

  const sanitized = playerNames.map(sanitizeName).filter(Boolean);
  if (sanitized.length < 2) {
    return res.status(400).json({ error: 'At least 2 valid player names are required.' });
  }

  const game = createGame(sanitized, gameMode);

  return res.status(201).json({
    gameId: game.id,
    players: game.players.map(({ id, name }) => ({ id, name })),
  });
});

app.get('/api/games/:gameId', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });
  return res.json(gameState(game));
});

app.post('/api/games/:gameId/throw', async (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });
  if (game.gameOver) return res.status(409).json({ error: 'Game is already over.' });

  const { playerId, target, multiplier } = req.body;
  const currentPlayer = game.players[game.currentPlayerIndex];

  if (currentPlayer.id !== playerId) {
    return res.status(403).json({ error: 'It is not your turn.' });
  }

  const t = Number(target);
  const m = Number(multiplier);

  if (![1, 2, 3].includes(m)) {
    return res.status(400).json({ error: 'Multiplier must be 1, 2 or 3.' });
  }

  // Validate target against the mode's allowed set
  const mode = game.gameMode || GAME_MODES.CUT_THROAT;
  const handler = getModeHandler(mode);

  if (t !== 0 && !handler.targets.includes(t)) {
    return res.status(400).json({ error: 'Invalid target.' });
  }
  if (t === 25 && m === 3) {
    return res.status(400).json({ error: 'Bullseye cannot be a triple (single=25, double=50 only).' });
  }

  if (game.dartsThrown >= 3) {
    return res.status(409).json({ error: 'Turn already complete, call end-turn first.' });
  }

  // Snapshot of all players BEFORE this throw (used by bounce/undo)
  const snapshot = game.players.map((p) => ({
    id: p.id,
    marks: { ...p.marks },
    score: p.score,
    ...(p.targetIndex !== undefined ? { targetIndex: p.targetIndex } : {}),
  }));

  const result = handler.processThrow(game.players, game.currentPlayerIndex, t, m);

  game.dartsThrown += 1;
  game.currentTurnThrows.push({ target: t, multiplier: m, result, snapshot });

  dartsThrown.inc();

  // x01 bust: the whole turn is void – restore the score from the start of
  // the turn and end the turn (no more darts until end-turn).
  if (isX01Mode(mode) && result.busted) {
    restoreSnapshot(game, game.currentTurnThrows[0].snapshot);
    game.dartsThrown = 3;
  }

  const winCheck = handler.checkWin(game.players);
  if (winCheck.gameOver) {
    await finishGame(game, winCheck.winnerId);
  }

  return sendUpdate(game, res);
});

app.post('/api/games/:gameId/end-turn', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });
  if (game.gameOver) return res.status(409).json({ error: 'Game is already over.' });

  const { playerId } = req.body;
  const currentPlayer = game.players[game.currentPlayerIndex];

  if (currentPlayer.id !== playerId) {
    return res.status(403).json({ error: 'It is not your turn.' });
  }

  game.turnHistory.push({
    playerId: currentPlayer.id,
    playerName: currentPlayer.name,
    throws: [...game.currentTurnThrows],
  });

  game.currentPlayerIndex = (game.currentPlayerIndex + 1) % game.players.length;
  game.dartsThrown = 0;
  game.currentTurnThrows = [];

  return sendUpdate(game, res);
});

app.post('/api/games/:gameId/kick', async (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });
  if (game.gameOver) return res.status(409).json({ error: 'Game is already over.' });

  const { playerId } = req.body;
  const currentPlayer = game.players[game.currentPlayerIndex];
  if (!currentPlayer || currentPlayer.id !== playerId) {
    return res.status(403).json({ error: 'Only the current player can be kicked.' });
  }

  const removedIndex = game.currentPlayerIndex;
  game.players.splice(removedIndex, 1);
  game.claimedPlayerIds.delete(playerId);

  game.currentPlayerIndex %= game.players.length;
  game.dartsThrown = 0;
  game.currentTurnThrows = [];

  const winCheck = game.players.length === 1
    ? { gameOver: true, winnerId: game.players[0].id }
    : getModeHandler(game.gameMode).checkWin(game.players);
  if (winCheck.gameOver) {
    await finishGame(game, winCheck.winnerId);
  } else {
    updateGauges();
  }

  return sendUpdate(game, res);
});

app.post('/api/games/:gameId/bounce', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });
  if (game.gameOver) return res.status(409).json({ error: 'Game is already over.' });

  const { playerId } = req.body;
  const currentPlayer = game.players[game.currentPlayerIndex];

  if (currentPlayer.id !== playerId) {
    return res.status(403).json({ error: 'It is not your turn.' });
  }

  if (game.currentTurnThrows.length === 0) {
    return res.status(409).json({ error: 'No throws to revert in the current turn.' });
  }

  const lastThrow = game.currentTurnThrows.pop();
  restoreSnapshot(game, lastThrow.snapshot);
  // Recount instead of decrementing: an x01 bust forces dartsThrown to 3.
  game.dartsThrown = game.currentTurnThrows.length;

  return sendUpdate(game, res);
});

app.post('/api/games/:gameId/undo-turn', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });
  if (game.gameOver) return res.status(409).json({ error: 'Game is already over.' });

  if (game.turnHistory.length === 0) {
    return res.status(409).json({ error: 'No previous turn to undo.' });
  }

  // Only allow undo if current player has not thrown yet
  if (game.currentTurnThrows.length > 0) {
    return res.status(409).json({ error: 'Current player has already thrown. Use bounce first.' });
  }

  // Pop the last completed turn
  const lastTurn = game.turnHistory.pop();

  // Restore player states from the snapshot of the first throw of that turn
  if (lastTurn.throws.length > 0 && lastTurn.throws[0].snapshot) {
    restoreSnapshot(game, lastTurn.throws[0].snapshot);
  }

  // Move back to the previous player
  const prevIndex = game.players.findIndex((p) => p.id === lastTurn.playerId);
  if (prevIndex !== -1) {
    game.currentPlayerIndex = prevIndex;
  } else {
    game.currentPlayerIndex = (game.currentPlayerIndex - 1 + game.players.length) % game.players.length;
  }

  game.dartsThrown = 0;
  game.currentTurnThrows = [];

  return sendUpdate(game, res);
});

app.post('/api/games/:gameId/claim/:playerId', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });

  const { playerId } = req.params;
  const player = game.players.find((p) => p.id === playerId);
  if (!player) return res.status(404).json({ error: 'Player not found.' });

  if (game.claimedPlayerIds.has(playerId)) {
    return res.status(409).json({ error: 'This player has already been taken by another device.' });
  }

  game.claimedPlayerIds.add(playerId);
  game.lastActivityAt = Date.now();
  io.to(game.id).emit('gameUpdate', gameState(game));
  return res.json({ ok: true });
});

app.post('/api/games/:gameId/reset', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });

  // Idempotent: if several devices hit "rematch" (display + phones), they all
  // land in the same new game instead of each creating their own.
  const existing = game.rematchId && games[game.rematchId];
  const newGame = existing || createGame(
    game.players.map((p) => p.name),
    game.gameMode || GAME_MODES.CUT_THROAT,
  );

  if (!existing) {
    game.rematchId = newGame.id;
    game.lastActivityAt = Date.now();
    // Notify every client still connected to the old game (display, mobiles,
    // shared) so they all follow the rematch to the new game instead of only
    // the device that triggered the reset.
    io.to(game.id).emit('rematch', { newGameId: newGame.id });
  }

  return res.status(201).json({
    gameId: newGame.id,
    players: newGame.players.map(({ id, name }) => ({ id, name })),
  });
});

app.get('/api/version', (req, res) => {
  res.json({ version: APP_VERSION });
});

app.get('/api/wins', (req, res) => {
  res.json(wins);
});

app.get('/api/results', (req, res) => {
  res.json(results);
});

const pageRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
});

app.get('/', pageRateLimit, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/display/:gameId', pageRateLimit, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'display.html'));
});

app.get('/join/:gameId', pageRateLimit, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'join.html'));
});

app.get('/play/:gameId/:playerId', pageRateLimit, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'mobile.html'));
});

app.get('/scoreboard', pageRateLimit, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'scoreboard.html'));
});

app.get('/shared/:gameId', pageRateLimit, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'shared.html'));
});

async function sendQr(req, res, pathPrefix) {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Game not found.' });

  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const url = proto + '://' + host + pathPrefix + req.params.gameId;

  try {
    const svg = await QRCode.toString(url, { type: 'svg', margin: 2, width: 250 });
    res.set('Content-Type', 'image/svg+xml');
    return res.send(svg);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to generate QR code.' });
  }
}

app.get('/api/games/:gameId/shared-qr', (req, res) => sendQr(req, res, '/shared/'));
app.get('/api/games/:gameId/join-qr', (req, res) => sendQr(req, res, '/join/'));

app.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});

// ── Socket.IO ─────────────────────────────────────────────────────────────────

io.on('connection', (socket) => {
  socketConnections.inc();

  socket.on('joinGame', ({ gameId: gid }) => {
    socket.join(gid);
    const game = games[gid];
    if (game) {
      socket.emit('gameUpdate', gameState(game));
    }
  });

  socket.on('disconnect', () => {
    socketConnections.dec();
  });
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function gameState(game) {
  const mode = game.gameMode || GAME_MODES.CUT_THROAT;
  const { targets } = getModeHandler(mode);

  return {
    id: game.id,
    gameMode: mode,
    players: game.players,
    currentPlayerId: game.players[game.currentPlayerIndex]?.id,
    dartsThrown: game.dartsThrown,
    currentTurnThrows: game.currentTurnThrows,
    turnHistory: game.turnHistory,
    gameOver: game.gameOver,
    winnerId: game.winnerId,
    targets,
    claimedPlayerIds: [...game.claimedPlayerIds],
    rematchId: game.rematchId || null,
    stats: computeStats(game),
  };
}

// ── Start server ──────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

async function start() {
  await initDb();
  wins = await loadWins();
  results = await loadResults();
  console.log('Loaded ' + wins.length + ' wins and ' + results.length + ' results from database');

  server.listen(PORT, () => {
    console.log('Darts server running on http://localhost:' + PORT);
  });
}

start().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});

module.exports = { app, server, games, cleanupGames };
