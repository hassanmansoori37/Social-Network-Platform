// server/index.js
// Main server entry point: Express REST API + Socket.io real-time layer

const express = require('express');
const http = require('http');
const cors = require('cors');
const path = require('path');
const { Server } = require('socket.io');

const { verifyToken } = require('./auth');
const routes = require('./routes');
require('./db'); // ensures DB + tables are initialized/seeded on boot

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
});

const PORT = process.env.PORT || 3000;

// ─── MIDDLEWARE ──────────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// Attach io instance to every request so route handlers can emit events
app.use((req, res, next) => {
  req.io = io;
  next();
});

app.use('/api', routes);

// Serve the SPA for any non-API route
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// ─── SOCKET.IO: REAL-TIME LAYER ──────────────────────────
// Tracks which userId is connected on which socket(s), for online-status + DMs
const onlineUsers = new Map(); // userId -> Set of socket ids

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  const payload = token ? verifyToken(token) : null;
  if (!payload) return next(new Error('Authentication required'));
  socket.user = payload;
  next();
});

io.on('connection', (socket) => {
  const userId = socket.user.id;
  console.log(`Socket connected: user ${userId} (${socket.user.name})`);

  // Join a personal room so we can target this user directly (notifications, DMs)
  socket.join('user_' + userId);

  if (!onlineUsers.has(userId)) onlineUsers.set(userId, new Set());
  onlineUsers.get(userId).add(socket.id);

  // Broadcast updated online list to everyone
  io.emit('presence:update', { onlineUserIds: [...onlineUsers.keys()] });

  // Typing indicator for DMs
  socket.on('typing:start', ({ toUserId }) => {
    io.to('user_' + toUserId).emit('typing:start', { fromUserId: userId });
  });
  socket.on('typing:stop', ({ toUserId }) => {
    io.to('user_' + toUserId).emit('typing:stop', { fromUserId: userId });
  });

  socket.on('disconnect', () => {
    const set = onlineUsers.get(userId);
    if (set) {
      set.delete(socket.id);
      if (set.size === 0) onlineUsers.delete(userId);
    }
    io.emit('presence:update', { onlineUserIds: [...onlineUsers.keys()] });
    console.log(`Socket disconnected: user ${userId}`);
  });
});

server.listen(PORT, () => {
  console.log(`\n🚀 Nexus server running at http://localhost:${PORT}`);
  console.log(`   Demo login: alex@nexus.com / password123\n`);
});
