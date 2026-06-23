// server/db.js
// JSON file-based database (zero native/C++ dependencies — works on any machine
// without build tools). Mimics the small subset of better-sqlite3's API that
// routes.js needs, so the rest of the app didn't need to change.

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

const DB_FILE = path.join(__dirname, 'nexus-data.json');

// ─── LOAD OR INITIALIZE DATA ─────────────────────────────
function loadData() {
  if (fs.existsSync(DB_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    } catch (err) {
      console.error('Corrupt DB file, reinitializing:', err.message);
    }
  }
  return {
    users: [],
    posts: [],
    comments: [],
    likes: [],
    friendships: [],
    notifications: [],
    messages: [],
    _counters: { users: 0, posts: 0, comments: 0, likes: 0, friendships: 0, notifications: 0, messages: 0 },
  };
}

let data = loadData();

function save() {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function nextId(table) {
  data._counters[table] = (data._counters[table] || 0) + 1;
  return data._counters[table];
}

function nowISO() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

// ─── TINY QUERY-BUILDER SHIM ─────────────────────────────
// Provides a `.prepare(sql).get/.all/.run(...)` surface so routes.js (written
// against better-sqlite3) keeps working unchanged. We don't actually parse
// SQL — instead we pattern-match the handful of statements used in this app.

function prepare(sql) {
  const norm = sql.trim().replace(/\s+/g, ' ');

  return {
    get(...params) { return runQuery(norm, params, 'get'); },
    all(...params) { return runQuery(norm, params, 'all'); },
    run(...params) { return runQuery(norm, params, 'run'); },
  };
}

function runQuery(sql, params, mode) {
  // ── USERS ──────────────────────────────────────────────
  if (sql.startsWith('SELECT COUNT(*) as c FROM users')) {
    return { c: data.users.length };
  }
  if (sql.startsWith('INSERT INTO users')) {
    const [name, email, password, bio, avatar_color] = params;
    const id = nextId('users');
    data.users.push({ id, name, email, password, bio: bio || '', avatar_color, created_at: nowISO() });
    save();
    return { lastInsertRowid: id };
  }
  if (sql === 'SELECT * FROM users WHERE email=?') {
    return data.users.find((u) => u.email === params[0]) || undefined;
  }
  if (sql === 'SELECT * FROM users WHERE id=?') {
    return data.users.find((u) => u.id === Number(params[0])) || undefined;
  }
  if (sql === 'SELECT id FROM users WHERE email=?') {
    const u = data.users.find((u) => u.email === params[0]);
    return u ? { id: u.id } : undefined;
  }
  if (sql === 'SELECT * FROM users WHERE id != ?') {
    return data.users.filter((u) => u.id !== Number(params[0]));
  }
  if (sql === 'SELECT * FROM users') {
    return data.users.slice();
  }
  if (sql.startsWith('SELECT * FROM users WHERE id IN')) {
    const ids = params.map(Number);
    return data.users.filter((u) => ids.includes(u.id));
  }

  // ── POSTS ──────────────────────────────────────────────
  if (sql.startsWith('INSERT INTO posts')) {
    const [user_id, text, media_path, privacy] = params;
    const id = nextId('posts');
    data.posts.push({ id, user_id, text, media_path: media_path || null, privacy: privacy || 'Everyone', created_at: nowISO() });
    save();
    return { lastInsertRowid: id };
  }
  if (sql === 'SELECT * FROM posts WHERE id=?') {
    return data.posts.find((p) => p.id === Number(params[0])) || undefined;
  }
  if (sql === 'SELECT * FROM posts ORDER BY created_at DESC') {
    return data.posts.slice().sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  if (sql === 'SELECT * FROM posts WHERE user_id=? ORDER BY created_at DESC') {
    return data.posts.filter((p) => p.user_id === Number(params[0]))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  if (sql === 'DELETE FROM posts WHERE id=?') {
    const before = data.posts.length;
    data.posts = data.posts.filter((p) => p.id !== Number(params[0]));
    // cascade
    data.comments = data.comments.filter((c) => c.post_id !== Number(params[0]));
    data.likes = data.likes.filter((l) => l.post_id !== Number(params[0]));
    save();
    return { changes: before - data.posts.length };
  }

  // ── LIKES ──────────────────────────────────────────────
  if (sql === 'SELECT COUNT(*) c FROM likes WHERE post_id=?') {
    return { c: data.likes.filter((l) => l.post_id === Number(params[0])).length };
  }
  if (sql === 'SELECT 1 FROM likes WHERE post_id=? AND user_id=?') {
    const found = data.likes.find((l) => l.post_id === Number(params[0]) && l.user_id === Number(params[1]));
    return found ? { 1: 1 } : undefined;
  }
  if (sql === 'SELECT * FROM likes WHERE post_id=? AND user_id=?') {
    return data.likes.find((l) => l.post_id === Number(params[0]) && l.user_id === Number(params[1]));
  }
  if (sql === 'INSERT INTO likes (post_id, user_id) VALUES (?, ?)') {
    const id = nextId('likes');
    data.likes.push({ id, post_id: Number(params[0]), user_id: Number(params[1]), created_at: nowISO() });
    save();
    return { lastInsertRowid: id };
  }
  if (sql === 'DELETE FROM likes WHERE id=?') {
    data.likes = data.likes.filter((l) => l.id !== Number(params[0]));
    save();
    return { changes: 1 };
  }

  // ── COMMENTS ───────────────────────────────────────────
  if (sql === 'INSERT INTO comments (post_id, user_id, text) VALUES (?, ?, ?)') {
    const id = nextId('comments');
    data.comments.push({ id, post_id: Number(params[0]), user_id: Number(params[1]), text: params[2], created_at: nowISO() });
    save();
    return { lastInsertRowid: id };
  }
  if (sql.startsWith('SELECT comments.*, users.name as user_name, users.avatar_color') && sql.includes('WHERE post_id=?')) {
    const comments = data.comments.filter((c) => c.post_id === Number(params[0]))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    return comments.map((c) => {
      const u = data.users.find((u) => u.id === c.user_id);
      return { ...c, user_name: u?.name, avatar_color: u?.avatar_color };
    });
  }
  if (sql.startsWith('SELECT comments.*, users.name as user_name, users.avatar_color') && sql.includes('WHERE comments.id=?')) {
    const c = data.comments.find((c) => c.id === Number(params[0]));
    if (!c) return undefined;
    const u = data.users.find((u) => u.id === c.user_id);
    return { ...c, user_name: u?.name, avatar_color: u?.avatar_color };
  }

  // ── FRIENDSHIPS ────────────────────────────────────────
  if (sql.startsWith('SELECT requester_id, addressee_id FROM friendships') && sql.includes("status='accepted'")) {
    const uid = Number(params[0]);
    return data.friendships.filter((f) => f.status === 'accepted' && (f.requester_id === uid || f.addressee_id === uid))
      .map((f) => ({ requester_id: f.requester_id, addressee_id: f.addressee_id }));
  }
  if (sql.startsWith('SELECT requester_id, addressee_id FROM friendships WHERE requester_id=? OR addressee_id=?')) {
    const uid = Number(params[0]);
    return data.friendships.filter((f) => f.requester_id === uid || f.addressee_id === uid)
      .map((f) => ({ requester_id: f.requester_id, addressee_id: f.addressee_id }));
  }
  if (sql.startsWith('SELECT friendships.id as friendship_id, users.* FROM friendships')) {
    const uid = Number(params[0]);
    return data.friendships.filter((f) => f.addressee_id === uid && f.status === 'pending')
      .map((f) => {
        const u = data.users.find((u) => u.id === f.requester_id);
        return { friendship_id: f.id, ...u };
      });
  }
  if (sql.startsWith('SELECT * FROM friendships WHERE (requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)')) {
    const [a, b, c, d] = params.map(Number);
    return data.friendships.find((f) => (f.requester_id === a && f.addressee_id === b) || (f.requester_id === c && f.addressee_id === d));
  }
  if (sql === 'INSERT INTO friendships (requester_id, addressee_id, status) VALUES (?, ?, ?)') {
    const id = nextId('friendships');
    data.friendships.push({ id, requester_id: Number(params[0]), addressee_id: Number(params[1]), status: params[2], created_at: nowISO() });
    save();
    return { lastInsertRowid: id };
  }
  if (sql === 'SELECT * FROM friendships WHERE id=?') {
    return data.friendships.find((f) => f.id === Number(params[0]));
  }
  if (sql === "UPDATE friendships SET status='accepted' WHERE id=?") {
    const f = data.friendships.find((f) => f.id === Number(params[0]));
    if (f) { f.status = 'accepted'; save(); }
    return { changes: f ? 1 : 0 };
  }
  if (sql === 'DELETE FROM friendships WHERE id=?') {
    const before = data.friendships.length;
    data.friendships = data.friendships.filter((f) => f.id !== Number(params[0]));
    save();
    return { changes: before - data.friendships.length };
  }

  // ── NOTIFICATIONS ──────────────────────────────────────
  if (sql === 'INSERT INTO notifications (user_id, type, actor_id, post_id, message) VALUES (?, ?, ?, ?, ?)') {
    const id = nextId('notifications');
    data.notifications.push({
      id, user_id: Number(params[0]), type: params[1], actor_id: Number(params[2]),
      post_id: params[3] ? Number(params[3]) : null, message: params[4], is_read: 0, created_at: nowISO(),
    });
    save();
    return { lastInsertRowid: id };
  }
  if (sql === 'SELECT * FROM notifications WHERE id=?') {
    return data.notifications.find((n) => n.id === Number(params[0]));
  }
  if (sql.startsWith('SELECT notifications.*, users.name as actor_name')) {
    const uid = Number(params[0]);
    return data.notifications.filter((n) => n.user_id === uid)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 50)
      .map((n) => {
        const u = data.users.find((u) => u.id === n.actor_id);
        return { ...n, actor_name: u?.name, actor_color: u?.avatar_color };
      });
  }
  if (sql === 'UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?') {
    const n = data.notifications.find((n) => n.id === Number(params[0]) && n.user_id === Number(params[1]));
    if (n) { n.is_read = 1; save(); }
    return { changes: n ? 1 : 0 };
  }
  if (sql === 'UPDATE notifications SET is_read=1 WHERE user_id=?') {
    let count = 0;
    data.notifications.forEach((n) => { if (n.user_id === Number(params[0])) { n.is_read = 1; count++; } });
    save();
    return { changes: count };
  }

  // ── MESSAGES ───────────────────────────────────────────
  if (sql.startsWith('SELECT * FROM messages WHERE (sender_id=? AND receiver_id=?)')) {
    const [a, b, c, d] = params.map(Number);
    return data.messages.filter((m) => (m.sender_id === a && m.receiver_id === b) || (m.sender_id === c && m.receiver_id === d))
      .sort((x, y) => x.created_at.localeCompare(y.created_at));
  }
  if (sql === 'INSERT INTO messages (sender_id, receiver_id, text) VALUES (?, ?, ?)') {
    const id = nextId('messages');
    data.messages.push({ id, sender_id: Number(params[0]), receiver_id: Number(params[1]), text: params[2], created_at: nowISO() });
    save();
    return { lastInsertRowid: id };
  }
  if (sql === 'SELECT * FROM messages WHERE id=?') {
    return data.messages.find((m) => m.id === Number(params[0]));
  }

  throw new Error('Unhandled query in JSON DB shim: ' + sql);
}

const db = {
  prepare,
  pragma() {}, // no-op, kept for API compatibility
  exec() {},   // no-op, schema is implicit in this JSON store
};

// ─── SEED DEMO DATA (only if empty) ──────────────────────
if (data.users.length === 0) {
  console.log('Seeding demo data...');
  const colors = ['#534AB7', '#D4537E', '#1D9E75', '#378ADD', '#BA7517', '#993556'];
  const hash = bcrypt.hashSync('password123', 8);

  const demoUsers = [
    ['Alex Chen', 'alex@nexus.com', 'Engineer @ Meta'],
    ['Sam Rivera', 'sam@nexus.com', 'Designer & traveler'],
    ['Jordan Blake', 'jordan@nexus.com', 'Photographer'],
    ['Maya Patel', 'maya@nexus.com', 'Startup founder'],
    ['Chris Lee', 'chris@nexus.com', 'Music producer'],
  ];

  demoUsers.forEach(([name, email, bio], i) => {
    const id = nextId('users');
    data.users.push({ id, name, email, password: hash, bio, avatar_color: colors[i % colors.length], created_at: nowISO() });
  });

  const p1 = nextId('posts');
  data.posts.push({ id: p1, user_id: 1, text: 'Just shipped a major feature after 3 weeks of work. Hitting deploy and watching it go live — best feeling! 🚀', media_path: null, privacy: 'Everyone', created_at: nowISO() });
  const p2 = nextId('posts');
  data.posts.push({ id: p2, user_id: 2, text: 'Morning run done ✅ 8.5km in the bag. Who else is training for something right now?', media_path: null, privacy: 'Everyone', created_at: nowISO() });
  const p3 = nextId('posts');
  data.posts.push({ id: p3, user_id: 3, text: 'Shot some photos at golden hour yesterday. The light was absolutely magical 📸', media_path: null, privacy: 'Everyone', created_at: nowISO() });

  const c1 = nextId('comments');
  data.comments.push({ id: c1, post_id: p1, user_id: 2, text: 'Congrats! What did you build?', created_at: nowISO() });

  data.likes.push({ id: nextId('likes'), post_id: p1, user_id: 2, created_at: nowISO() });
  data.likes.push({ id: nextId('likes'), post_id: p1, user_id: 3, created_at: nowISO() });

  data.friendships.push({ id: nextId('friendships'), requester_id: 2, addressee_id: 1, status: 'pending', created_at: nowISO() });

  save();

  console.log('Demo accounts (password: password123):');
  demoUsers.forEach(([name, email]) => console.log(`  ${email}`));
}

module.exports = db;
