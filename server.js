const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const { Server } = require('socket.io');
const { AccessToken } = require('livekit-server-sdk');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'kinlami.html'));
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const PORT = process.env.PORT || 3000;
const TABLE_PASSWORD = process.env.TABLE_PASSWORD || 'constance';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || '';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || '';
const LIVEKIT_URL = process.env.LIVEKIT_URL || '';

// In-memory table state for tables 7700–7710
const tables = {};

function getOrCreateTable(tableId) {
  if (!tables[tableId]) {
    tables[tableId] = {
      id: tableId,
      boardType: 'square',
      suSocketId: null,
      playerSocketId: null,
      players: {}, // socketId -> { name, isSuperUser, color }
      started: false,
      firstPlayerColor: Math.random() < 0.5 ? 'R' : 'B',
      countdownTimer: null,
      secondsLeft: 300,
      layout: null,
      turn: 'R',
      moves: []
    };
  }
  return tables[tableId];
}

function stopTableTimer(table) {
  if (table.countdownTimer) {
    clearInterval(table.countdownTimer);
    table.countdownTimer = null;
  }
}

function emitLobbyState(table) {
  const list = Object.entries(table.players).map(([socketId, p]) => ({
    socketId,
    name: p.name,
    isSuperUser: p.isSuperUser,
    color: p.color
  }));
  io.to(table.id).emit('lobby_state', {
    tableId: table.id,
    boardType: table.boardType,
    secondsLeft: table.secondsLeft,
    started: table.started,
    players: list
  });
}

function startTableTimer(table) {
  stopTableTimer(table);
  table.secondsLeft = 300;
  table.countdownTimer = setInterval(() => {
    table.secondsLeft -= 1;
    io.to(table.id).emit('countdown_tick', { secondsLeft: Math.max(0, table.secondsLeft) });
    if (table.secondsLeft <= 0) {
      stopTableTimer(table);
      table.started = true;
      io.to(table.id).emit('game_start', {
        boardType: table.boardType,
        useAI: !table.playerSocketId,
        firstPlayerColor: table.firstPlayerColor
      });
    }
  }, 1000);
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, tables: Object.keys(tables).length });
});

// Optional LiveKit voice token endpoint
app.post('/api/livekit-token', async (req, res) => {
  try {
    if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || !LIVEKIT_URL) {
      return res.status(503).json({
        error: 'LiveKit credentials (LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_URL) are not configured on server.'
      });
    }
    const { tableId, playerName } = req.body || {};
    if (!tableId || !playerName) {
      return res.status(400).json({ error: 'tableId and playerName are required.' });
    }
    const cleanId = String(tableId).trim().toLowerCase().replace(/su$/, '');
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity: `${playerName}-${Date.now()}`,
      name: playerName
    });
    at.addGrant({
      roomJoin: true,
      room: `kinlami-${cleanId}`,
      canPublish: true,
      canSubscribe: true
    });
    const token = await at.toJwt();
    res.json({ token, url: LIVEKIT_URL });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

io.on('connection', (socket) => {
  let activeTableId = null;

  socket.on('join_table', ({ tableId, playerName, isSuperUser, boardType, password }) => {
    if (password !== TABLE_PASSWORD) {
      socket.emit('join_error', { message: 'Incorrect password. Access denied.' });
      return;
    }
    const cleanId = String(tableId || '').trim().toLowerCase().replace(/su$/, '');
    const validId = /^(770[0-9]|7710)$/.test(cleanId);
    if (!validId) {
      socket.emit('join_error', { message: 'Invalid table number (7700–7710).' });
      return;
    }

    const table = getOrCreateTable(cleanId);

    if (table.started && socket.id !== table.suSocketId && socket.id !== table.playerSocketId) {
      socket.emit('join_error', { message: `Table ${cleanId} already has a game in progress.` });
      return;
    }

    if (isSuperUser && table.suSocketId && table.suSocketId !== socket.id) {
      socket.emit('join_error', { message: `Table ${cleanId} already has a Super User.` });
      return;
    }
    if (!isSuperUser && table.playerSocketId && table.playerSocketId !== socket.id) {
      socket.emit('join_error', { message: `Table ${cleanId} already has a second player.` });
      return;
    }

    activeTableId = cleanId;
    socket.join(activeTableId);

    const color = isSuperUser
      ? table.firstPlayerColor
      : (table.firstPlayerColor === 'R' ? 'B' : 'R');

    if (isSuperUser) {
      table.suSocketId = socket.id;
      if (boardType === 'square' || boardType === 'random') {
        table.boardType = boardType;
      }
      if (!table.started && !table.countdownTimer) {
        startTableTimer(table);
      }
    } else {
      table.playerSocketId = socket.id;
    }

    table.players[socket.id] = { name: playerName, isSuperUser: Boolean(isSuperUser), color };
    socket.emit('join_success', { tableId: activeTableId, color, isSuperUser: Boolean(isSuperUser), boardType: table.boardType });
    emitLobbyState(table);
  });

  socket.on('start_now', ({ tableId, layout }) => {
    const cleanId = String(tableId || '').trim().toLowerCase().replace(/su$/, '');
    const table = tables[cleanId];
    if (!table || socket.id !== table.suSocketId) return;
    stopTableTimer(table);
    table.started = true;
    table.layout = layout || null;
    table.turn = 'R';
    table.moves = [];
    io.to(table.id).emit('game_start', {
      boardType: table.boardType,
      useAI: !table.playerSocketId,
      firstPlayerColor: table.firstPlayerColor,
      layout: table.layout
    });
  });

  socket.on('place_marble', ({ tableId, r, c, color }) => {
    const cleanId = String(tableId || '').trim().toLowerCase().replace(/su$/, '');
    const table = tables[cleanId];
    if (!table || !table.started) return;
    table.moves.push({ r, c, color });
    table.turn = color === 'R' ? 'B' : 'R';
    socket.to(table.id).emit('opponent_move', { r, c, color });
  });

  socket.on('rematch_request', ({ tableId, layout }) => {
    const cleanId = String(tableId || '').trim().toLowerCase().replace(/su$/, '');
    const table = tables[cleanId];
    if (!table) return;
    table.firstPlayerColor = table.firstPlayerColor === 'R' ? 'B' : 'R';
    for (const p of Object.values(table.players)) {
      p.color = p.isSuperUser
        ? table.firstPlayerColor
        : (table.firstPlayerColor === 'R' ? 'B' : 'R');
    }
    table.layout = layout || null;
    table.turn = 'R';
    table.moves = [];
    io.to(table.id).emit('rematch_start', {
      firstPlayerColor: table.firstPlayerColor,
      layout: table.layout
    });
    emitLobbyState(table);
  });

  socket.on('cc_message', ({ tableId, speaker, text }) => {
    socket.to(String(tableId)).emit('cc_message', { speaker, text });
  });

  socket.on('disconnect', () => {
    if (!activeTableId || !tables[activeTableId]) return;
    const table = tables[activeTableId];
    delete table.players[socket.id];
    if (table.suSocketId === socket.id) table.suSocketId = null;
    if (table.playerSocketId === socket.id) table.playerSocketId = null;

    if (!table.suSocketId && !table.playerSocketId) {
      stopTableTimer(table);
      delete tables[activeTableId];
    } else {
      emitLobbyState(table);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Kinlami server listening on port ${PORT}`);
});