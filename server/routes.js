// server/routes.js
const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const { generateToken, authMiddleware } = require('./auth');

const router = express.Router();

// ─── FILE UPLOAD CONFIG ──────────────────────────────────
const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 }, // 8MB
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp|mp4|webm/;
    const ok = allowed.test(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : new Error('Unsupported file type'), ok);
  },
});

// ─── HELPERS ─────────────────────────────────────────────
function publicUser(u) {
  if (!u) return null;
  return { id: u.id, name: u.name, email: u.email, bio: u.bio, avatar_color: u.avatar_color };
}

function getFriendIds(userId) {
  const rows = db
    .prepare(
      `SELECT requester_id, addressee_id FROM friendships
       WHERE status='accepted' AND (requester_id=? OR addressee_id=?)`
    )
    .all(userId, userId);
  return rows.map((r) => (r.requester_id === userId ? r.addressee_id : r.requester_id));
}

function postWithDetails(post, viewerId) {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(post.user_id);
  const likeCount = db.prepare('SELECT COUNT(*) c FROM likes WHERE post_id=?').get(post.id).c;
  const liked = !!db
    .prepare('SELECT 1 FROM likes WHERE post_id=? AND user_id=?')
    .get(post.id, viewerId);
  const comments = db
    .prepare(
      `SELECT comments.*, users.name as user_name, users.avatar_color
       FROM comments JOIN users ON comments.user_id = users.id
       WHERE post_id=? ORDER BY comments.created_at ASC`
    )
    .all(post.id);

  return {
    id: post.id,
    text: post.text,
    media_path: post.media_path,
    privacy: post.privacy,
    created_at: post.created_at,
    user: publicUser(user),
    likeCount,
    liked,
    comments: comments.map((c) => ({
      id: c.id,
      text: c.text,
      created_at: c.created_at,
      user: { id: c.user_id, name: c.user_name, avatar_color: c.avatar_color },
    })),
  };
}

function createNotification(io, { userId, type, actorId, postId, message }) {
  const info = db
    .prepare(
      'INSERT INTO notifications (user_id, type, actor_id, post_id, message) VALUES (?, ?, ?, ?, ?)'
    )
    .run(userId, type, actorId, postId || null, message);
  const notif = db.prepare('SELECT * FROM notifications WHERE id=?').get(info.lastInsertRowid);
  // Push in real time to the target user's room if they're connected
  io.to('user_' + userId).emit('notification:new', notif);
  return notif;
}

// ═══════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════

router.post('/auth/register', (req, res) => {
  const { name, email, password, bio } = req.body;
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required' });
  }
  const existing = db.prepare('SELECT id FROM users WHERE email=?').get(email);
  if (existing) return res.status(409).json({ error: 'Email already registered' });

  const colors = ['#534AB7', '#D4537E', '#1D9E75', '#378ADD', '#BA7517', '#993556'];
  const color = colors[Math.floor(Math.random() * colors.length)];
  const hash = bcrypt.hashSync(password, 8);

  const info = db
    .prepare('INSERT INTO users (name, email, password, bio, avatar_color) VALUES (?, ?, ?, ?, ?)')
    .run(name, email, hash, bio || '', color);

  const user = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
  const token = generateToken(user);
  res.json({ token, user: publicUser(user) });
});

router.post('/auth/login', (req, res) => {
  const { email, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const token = generateToken(user);
  res.json({ token, user: publicUser(user) });
});

router.get('/auth/me', authMiddleware, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  res.json({ user: publicUser(user) });
});

// ═══════════════════════════════════════════════════════
// POSTS
// ═══════════════════════════════════════════════════════

router.get('/posts', authMiddleware, (req, res) => {
  const viewerId = req.user.id;
  const friendIds = getFriendIds(viewerId);

  const allPosts = db.prepare('SELECT * FROM posts ORDER BY created_at DESC').all();
  const visible = allPosts.filter((p) => {
    if (p.user_id === viewerId) return true;
    if (p.privacy === 'Everyone') return true;
    if (p.privacy === 'Friends') return friendIds.includes(p.user_id);
    return false; // 'Only me'
  });

  res.json({ posts: visible.map((p) => postWithDetails(p, viewerId)) });
});

router.post('/posts', authMiddleware, upload.single('media'), (req, res) => {
  const { text, privacy } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Post text is required' });

  const mediaPath = req.file ? '/uploads/' + req.file.filename : null;
  const info = db
    .prepare('INSERT INTO posts (user_id, text, media_path, privacy) VALUES (?, ?, ?, ?)')
    .run(req.user.id, text.trim(), mediaPath, privacy || 'Everyone');

  const post = db.prepare('SELECT * FROM posts WHERE id=?').get(info.lastInsertRowid);
  const full = postWithDetails(post, req.user.id);

  // Broadcast new post to everyone live
  req.io.emit('post:new', full);
  res.status(201).json({ post: full });
});

router.delete('/posts/:id', authMiddleware, (req, res) => {
  const post = db.prepare('SELECT * FROM posts WHERE id=?').get(req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (post.user_id !== req.user.id) return res.status(403).json({ error: 'Not your post' });

  db.prepare('DELETE FROM posts WHERE id=?').run(post.id);
  req.io.emit('post:deleted', { id: post.id });
  res.json({ success: true });
});

// ─── LIKES ───────────────────────────────────────────────
router.post('/posts/:id/like', authMiddleware, (req, res) => {
  const postId = req.params.id;
  const post = db.prepare('SELECT * FROM posts WHERE id=?').get(postId);
  if (!post) return res.status(404).json({ error: 'Post not found' });

  const existing = db
    .prepare('SELECT * FROM likes WHERE post_id=? AND user_id=?')
    .get(postId, req.user.id);

  let liked;
  if (existing) {
    db.prepare('DELETE FROM likes WHERE id=?').run(existing.id);
    liked = false;
  } else {
    db.prepare('INSERT INTO likes (post_id, user_id) VALUES (?, ?)').run(postId, req.user.id);
    liked = true;
    if (post.user_id !== req.user.id) {
      createNotification(req.io, {
        userId: post.user_id,
        type: 'like',
        actorId: req.user.id,
        postId,
        message: `${req.user.name} liked your post`,
      });
    }
  }

  const likeCount = db.prepare('SELECT COUNT(*) c FROM likes WHERE post_id=?').get(postId).c;

  // Real-time broadcast to all connected clients
  req.io.emit('post:like', { postId: Number(postId), likeCount, userId: req.user.id, liked });
  res.json({ liked, likeCount });
});

// ─── COMMENTS ────────────────────────────────────────────
router.post('/posts/:id/comments', authMiddleware, (req, res) => {
  const postId = req.params.id;
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Comment text required' });

  const post = db.prepare('SELECT * FROM posts WHERE id=?').get(postId);
  if (!post) return res.status(404).json({ error: 'Post not found' });

  const info = db
    .prepare('INSERT INTO comments (post_id, user_id, text) VALUES (?, ?, ?)')
    .run(postId, req.user.id, text.trim());

  const row = db
    .prepare(
      `SELECT comments.*, users.name as user_name, users.avatar_color
       FROM comments JOIN users ON comments.user_id = users.id WHERE comments.id=?`
    )
    .get(info.lastInsertRowid);

  const comment = {
    id: row.id,
    text: row.text,
    created_at: row.created_at,
    user: { id: row.user_id, name: row.user_name, avatar_color: row.avatar_color },
  };

  if (post.user_id !== req.user.id) {
    createNotification(req.io, {
      userId: post.user_id,
      type: 'comment',
      actorId: req.user.id,
      postId,
      message: `${req.user.name} commented on your post`,
    });
  }

  req.io.emit('post:comment', { postId: Number(postId), comment });
  res.status(201).json({ comment });
});

// ═══════════════════════════════════════════════════════
// FRIENDS
// ═══════════════════════════════════════════════════════

router.get('/friends', authMiddleware, (req, res) => {
  const userId = req.user.id;
  const friendIds = getFriendIds(userId);
  const friends = friendIds.length
    ? db
        .prepare(`SELECT * FROM users WHERE id IN (${friendIds.map(() => '?').join(',')})`)
        .all(...friendIds)
        .map(publicUser)
    : [];
  res.json({ friends });
});

router.get('/friends/requests', authMiddleware, (req, res) => {
  const incoming = db
    .prepare(
      `SELECT friendships.id as friendship_id, users.* FROM friendships
       JOIN users ON friendships.requester_id = users.id
       WHERE friendships.addressee_id=? AND friendships.status='pending'`
    )
    .all(req.user.id);
  res.json({ requests: incoming.map((r) => ({ friendship_id: r.friendship_id, ...publicUser(r) })) });
});

router.get('/friends/suggestions', authMiddleware, (req, res) => {
  const userId = req.user.id;
  const friendIds = getFriendIds(userId);
  const pendingOrDeclined = db
    .prepare(
      `SELECT requester_id, addressee_id FROM friendships WHERE requester_id=? OR addressee_id=?`
    )
    .all(userId, userId)
    .flatMap((r) => [r.requester_id, r.addressee_id]);

  const exclude = new Set([userId, ...friendIds, ...pendingOrDeclined]);
  const all = db.prepare('SELECT * FROM users').all();
  const suggestions = all.filter((u) => !exclude.has(u.id)).map(publicUser);
  res.json({ suggestions });
});

router.post('/friends/request/:userId', authMiddleware, (req, res) => {
  const addresseeId = Number(req.params.userId);
  if (addresseeId === req.user.id) return res.status(400).json({ error: "Can't friend yourself" });

  const existing = db
    .prepare(
      `SELECT * FROM friendships WHERE (requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)`
    )
    .get(req.user.id, addresseeId, addresseeId, req.user.id);
  if (existing) return res.status(409).json({ error: 'Friendship already exists or pending' });

  const info = db
    .prepare('INSERT INTO friendships (requester_id, addressee_id, status) VALUES (?, ?, ?)')
    .run(req.user.id, addresseeId, 'pending');

  createNotification(req.io, {
    userId: addresseeId,
    type: 'friend_request',
    actorId: req.user.id,
    message: `${req.user.name} sent you a friend request`,
  });

  res.status(201).json({ friendship_id: info.lastInsertRowid });
});

router.post('/friends/accept/:friendshipId', authMiddleware, (req, res) => {
  const fr = db.prepare('SELECT * FROM friendships WHERE id=?').get(req.params.friendshipId);
  if (!fr || fr.addressee_id !== req.user.id) {
    return res.status(404).json({ error: 'Friend request not found' });
  }
  db.prepare("UPDATE friendships SET status='accepted' WHERE id=?").run(fr.id);

  createNotification(req.io, {
    userId: fr.requester_id,
    type: 'friend_accept',
    actorId: req.user.id,
    message: `${req.user.name} accepted your friend request`,
  });

  req.io.emit('friend:update', { userId: fr.requester_id, friendId: fr.addressee_id });
  res.json({ success: true });
});

router.post('/friends/decline/:friendshipId', authMiddleware, (req, res) => {
  const fr = db.prepare('SELECT * FROM friendships WHERE id=?').get(req.params.friendshipId);
  if (!fr || fr.addressee_id !== req.user.id) {
    return res.status(404).json({ error: 'Friend request not found' });
  }
  db.prepare('DELETE FROM friendships WHERE id=?').run(fr.id);
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════
// NOTIFICATIONS
// ═══════════════════════════════════════════════════════

router.get('/notifications', authMiddleware, (req, res) => {
  const rows = db
    .prepare(
      `SELECT notifications.*, users.name as actor_name, users.avatar_color as actor_color
       FROM notifications JOIN users ON notifications.actor_id = users.id
       WHERE notifications.user_id=? ORDER BY notifications.created_at DESC LIMIT 50`
    )
    .all(req.user.id);
  res.json({ notifications: rows });
});

router.post('/notifications/:id/read', authMiddleware, (req, res) => {
  db.prepare('UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?').run(
    req.params.id,
    req.user.id
  );
  res.json({ success: true });
});

router.post('/notifications/read-all', authMiddleware, (req, res) => {
  db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=?').run(req.user.id);
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════
// MESSAGES
// ═══════════════════════════════════════════════════════

router.get('/messages/:userId', authMiddleware, (req, res) => {
  const otherId = Number(req.params.userId);
  const rows = db
    .prepare(
      `SELECT * FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)
       ORDER BY created_at ASC`
    )
    .all(req.user.id, otherId, otherId, req.user.id);
  res.json({ messages: rows });
});

router.post('/messages/:userId', authMiddleware, (req, res) => {
  const receiverId = Number(req.params.userId);
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Message text required' });

  const info = db
    .prepare('INSERT INTO messages (sender_id, receiver_id, text) VALUES (?, ?, ?)')
    .run(req.user.id, receiverId, text.trim());

  const message = db.prepare('SELECT * FROM messages WHERE id=?').get(info.lastInsertRowid);

  // Real-time delivery to receiver if online
  req.io.to('user_' + receiverId).emit('message:new', message);
  res.status(201).json({ message });
});

// ═══════════════════════════════════════════════════════
// USERS
// ═══════════════════════════════════════════════════════

router.get('/users', authMiddleware, (req, res) => {
  const users = db.prepare('SELECT * FROM users WHERE id != ?').all(req.user.id);
  res.json({ users: users.map(publicUser) });
});

router.get('/users/:id/posts', authMiddleware, (req, res) => {
  const posts = db
    .prepare('SELECT * FROM posts WHERE user_id=? ORDER BY created_at DESC')
    .all(req.params.id);
  res.json({ posts: posts.map((p) => postWithDetails(p, req.user.id)) });
});

module.exports = router;
