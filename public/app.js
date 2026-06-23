// public/app.js
// Frontend logic: talks to the real REST API and listens to real Socket.io events.

// ─── VIEWPORT HEIGHT FIX (Windows taskbar / browser chrome quirk) ───────
// Sets an exact pixel height via JS instead of relying on CSS vh units,
// which can sometimes overflow past the visible window on Windows.
function fixViewportHeight() {
  const h = window.innerHeight;
  document.documentElement.style.setProperty('--app-height', h + 'px');
  const authWrap = document.getElementById('auth-wrap');
  const app = document.getElementById('app');
  if (authWrap) authWrap.style.height = h + 'px';
  if (app) app.style.height = h + 'px';
}
window.addEventListener('resize', fixViewportHeight);
window.addEventListener('load', fixViewportHeight);
fixViewportHeight();

const API = '/api';
let TOKEN = localStorage.getItem('nexus_token') || null;
let ME = JSON.parse(localStorage.getItem('nexus_user') || 'null');
let socket = null;
let onlineUserIds = [];
let activeChatUserId = null;
let allUsersCache = [];
let typingTimeout = null;

// ─── API HELPER ─────────────────────────────────────────
async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (TOKEN) headers['Authorization'] = 'Bearer ' + TOKEN;
  if (!(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    if (options.body) options.body = JSON.stringify(options.body);
  }
  const res = await fetch(API + path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// ─── AUTH ────────────────────────────────────────────────
function togglePassword(inputId, iconSpan) {
  const input = document.getElementById(inputId);
  const icon = iconSpan.querySelector('i');
  if (input.type === 'password') {
    input.type = 'text';
    icon.classList.remove('ti-eye');
    icon.classList.add('ti-eye-off');
  } else {
    input.type = 'password';
    icon.classList.remove('ti-eye-off');
    icon.classList.add('ti-eye');
  }
}

function switchAuthTab(tab) {
  document.getElementById('tab-login').classList.toggle('active', tab === 'login');
  document.getElementById('tab-register').classList.toggle('active', tab === 'register');
  document.getElementById('login-form').style.display = tab === 'login' ? 'flex' : 'none';
  document.getElementById('register-form').style.display = tab === 'register' ? 'flex' : 'none';
  document.getElementById('auth-error').textContent = '';
}

async function handleLogin(e) {
  e.preventDefault();
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;
  try {
    const data = await api('/auth/login', { method: 'POST', body: { email, password } });
    onAuthSuccess(data);
  } catch (err) {
    document.getElementById('auth-error').textContent = err.message;
  }
  return false;
}

async function handleRegister(e) {
  e.preventDefault();
  const name = document.getElementById('reg-name').value;
  const email = document.getElementById('reg-email').value;
  const password = document.getElementById('reg-password').value;
  const bio = document.getElementById('reg-bio').value;
  try {
    const data = await api('/auth/register', { method: 'POST', body: { name, email, password, bio } });
    onAuthSuccess(data);
  } catch (err) {
    document.getElementById('auth-error').textContent = err.message;
  }
  return false;
}

function onAuthSuccess(data) {
  TOKEN = data.token;
  ME = data.user;
  localStorage.setItem('nexus_token', TOKEN);
  localStorage.setItem('nexus_user', JSON.stringify(ME));
  bootApp();
}

function handleLogout() {
  localStorage.removeItem('nexus_token');
  localStorage.removeItem('nexus_user');
  if (socket) socket.disconnect();
  location.reload();
}

// ─── BOOT ────────────────────────────────────────────────
async function bootApp() {
  document.getElementById('auth-wrap').style.display = 'none';
  document.getElementById('app').style.display = 'flex';
  fixViewportHeight();

  document.getElementById('my-avatar').style.background = ME.avatar_color;
  document.getElementById('my-avatar').textContent = initials(ME.name);
  document.getElementById('compose-avatar').style.background = ME.avatar_color;
  document.getElementById('compose-avatar').textContent = initials(ME.name);

  connectSocket();
  await Promise.all([loadPosts(), loadFriendRequests(), loadNotifications(), loadUsers()]);
}

function initials(name) {
  return name.split(' ').map((x) => x[0]).join('').toUpperCase().slice(0, 2);
}

// Auto-login if token already stored
if (TOKEN && ME) {
  bootApp();
}

// ─── SOCKET.IO (REAL-TIME) ──────────────────────────────
function connectSocket() {
  socket = io({ auth: { token: TOKEN } });

  socket.on('connect', () => {
    document.getElementById('ws-dot').classList.add('connected');
    document.getElementById('ws-status').textContent = 'Live — connected';
  });

  socket.on('disconnect', () => {
    document.getElementById('ws-dot').classList.remove('connected');
    document.getElementById('ws-status').textContent = 'Disconnected';
  });

  // New post created by anyone -> prepend to feed live
  socket.on('post:new', (post) => {
    if (post.user.id === ME.id) return; // we already render our own optimistically
    const list = document.getElementById('posts-list');
    if (list) list.insertAdjacentHTML('afterbegin', postHTML(post));
    showToast(`${post.user.name} just posted something new`);
  });

  socket.on('post:deleted', ({ id }) => {
    const el = document.getElementById('post-' + id);
    if (el) el.remove();
  });

  // Live like count sync across all clients
  socket.on('post:like', ({ postId, likeCount, userId }) => {
    const countEl = document.querySelector(`#post-${postId} .like-count`);
    if (countEl) countEl.textContent = likeCount;
    if (userId === ME.id) {
      const btn = document.querySelector(`#post-${postId} .like-btn`);
      if (btn) btn.classList.toggle('liked');
    }
  });

  // Live comment sync
  socket.on('post:comment', ({ postId, comment }) => {
    const section = document.querySelector(`#post-${postId} .comments-section`);
    const countEl = document.querySelector(`#post-${postId} .comment-count`);
    if (countEl) countEl.textContent = Number(countEl.textContent) + 1;
    if (section) {
      const inputWrap = section.querySelector('.comment-input-wrap');
      inputWrap.insertAdjacentHTML('beforebegin', commentHTML(comment));
    }
  });

  // Real-time notification push
  socket.on('notification:new', (notif) => {
    prependNotif(notif);
    bumpNotifBadge(1);
    showToast(notif.message);
  });

  // Friend list changed somewhere -> refresh requests/suggestions
  socket.on('friend:update', () => {
    loadFriendRequests();
  });

  // Online presence
  socket.on('presence:update', ({ onlineUserIds: ids }) => {
    onlineUserIds = ids;
    renderOnlineList();
    renderChatUserList();
  });

  // Direct messages
  socket.on('message:new', (msg) => {
    if (activeChatUserId === msg.sender_id) {
      appendMessage(msg);
    } else {
      showToast('New message received');
    }
  });

  socket.on('typing:start', ({ fromUserId }) => {
    if (activeChatUserId === fromUserId) {
      document.getElementById('typing-indicator').textContent = 'Typing…';
    }
  });
  socket.on('typing:stop', ({ fromUserId }) => {
    if (activeChatUserId === fromUserId) {
      document.getElementById('typing-indicator').textContent = '';
    }
  });
}

// ─── POSTS ───────────────────────────────────────────────
let selectedMediaFile = null;

function postHTML(p) {
  const isMine = p.user.id === ME.id;
  const mediaHTML = p.media_path
    ? `<div class="post-media">${
        /\.(mp4|webm)$/i.test(p.media_path)
          ? `<video src="${p.media_path}" controls></video>`
          : `<img src="${p.media_path}" alt="post media">`
      }</div>`
    : '';
  const privIcon = p.privacy === 'Everyone' ? 'ti-world' : p.privacy === 'Friends' ? 'ti-users' : 'ti-lock';

  return `<div class="card" id="post-${p.id}">
    <div class="post-header">
      <div class="avatar" style="background:${p.user.avatar_color}">${initials(p.user.name)}</div>
      <div class="post-meta">
        <div class="post-name">${escapeHtml(p.user.name)}</div>
        <div class="post-sub">${timeAgo(p.created_at)} · <i class="ti ${privIcon}" style="font-size:11px"></i> ${p.privacy}</div>
      </div>
      ${isMine ? `<div class="post-menu delete-btn" onclick="deletePost(${p.id})"><i class="ti ti-trash"></i></div>` : ''}
    </div>
    <div class="post-body">${escapeHtml(p.text)}</div>
    ${mediaHTML}
    <div class="post-actions">
      <button class="action-btn like-btn ${p.liked ? 'liked' : ''}" onclick="toggleLike(${p.id})">
        <i class="ti ${p.liked ? 'ti-heart-filled' : 'ti-heart'}"></i>
        <span class="like-count">${p.likeCount}</span>
      </button>
      <button class="action-btn" onclick="toggleComments(${p.id})">
        <i class="ti ti-message-circle"></i>
        <span class="comment-count">${p.comments.length}</span>
      </button>
    </div>
    <div class="comments-section" style="display:${p.comments.length ? 'block' : 'none'}">
      ${p.comments.map((c) => commentHTML(c)).join('')}
      <div class="comment-input-wrap">
        <div class="avatar" style="width:28px;height:28px;font-size:11px;background:${ME.avatar_color}">${initials(ME.name)}</div>
        <input class="comment-input" placeholder="Write a comment…" id="cin-${p.id}" onkeydown="if(event.key==='Enter')addComment(${p.id})">
        <button class="send-btn" onclick="addComment(${p.id})"><i class="ti ti-send" style="font-size:14px"></i></button>
      </div>
    </div>
  </div>`;
}

function commentHTML(c) {
  return `<div class="comment">
    <div class="avatar" style="width:28px;height:28px;font-size:11px;background:${c.user.avatar_color}">${initials(c.user.name)}</div>
    <div class="comment-bubble">
      <div class="comment-author">${escapeHtml(c.user.name)}</div>
      <div class="comment-text">${escapeHtml(c.text)}</div>
    </div>
  </div>`;
}

async function loadPosts() {
  const { posts } = await api('/posts');
  document.getElementById('posts-list').innerHTML = posts.map(postHTML).join('') ||
    '<div class="empty-state">No posts yet. Be the first to share something!</div>';
}

function handleMediaSelect(e) {
  selectedMediaFile = e.target.files[0] || null;
  const wrap = document.getElementById('media-preview-wrap');
  if (!selectedMediaFile) { wrap.innerHTML = ''; return; }
  const url = URL.createObjectURL(selectedMediaFile);
  const isVideo = selectedMediaFile.type.startsWith('video');
  wrap.innerHTML = `
    ${isVideo ? `<video src="${url}" class="media-preview-img" controls></video>` : `<img src="${url}" class="media-preview-img">`}
    <span class="media-preview-remove" onclick="clearMedia()">Remove</span>`;
  togglePostBtn();
}

function clearMedia() {
  selectedMediaFile = null;
  document.getElementById('media-input').value = '';
  document.getElementById('media-preview-wrap').innerHTML = '';
  togglePostBtn();
}

function togglePostBtn() {
  const text = document.getElementById('compose-text').value.trim();
  document.getElementById('post-btn').disabled = !text && !selectedMediaFile;
}

async function submitPost() {
  const text = document.getElementById('compose-text').value.trim();
  const privacy = document.getElementById('privacy-sel').value;
  if (!text && !selectedMediaFile) return;

  const formData = new FormData();
  formData.append('text', text || '📎 shared media');
  formData.append('privacy', privacy);
  if (selectedMediaFile) formData.append('media', selectedMediaFile);

  try {
    const { post } = await api('/posts', { method: 'POST', body: formData });
    document.getElementById('posts-list').insertAdjacentHTML('afterbegin', postHTML(post));
    document.getElementById('compose-text').value = '';
    clearMedia();
    togglePostBtn();
    showToast('✅ Post published!');
  } catch (err) {
    showToast('❌ ' + err.message);
  }
}

async function deletePost(id) {
  if (!confirm('Delete this post?')) return;
  try {
    await api('/posts/' + id, { method: 'DELETE' });
    document.getElementById('post-' + id)?.remove();
  } catch (err) {
    showToast('❌ ' + err.message);
  }
}

async function toggleLike(id) {
  try {
    await api(`/posts/${id}/like`, { method: 'POST' });
    // UI updates arrive via the post:like socket event for consistency
  } catch (err) {
    showToast('❌ ' + err.message);
  }
}

function toggleComments(id) {
  const section = document.querySelector(`#post-${id} .comments-section`);
  if (section) section.style.display = section.style.display === 'none' ? 'block' : 'none';
}

async function addComment(id) {
  const input = document.getElementById('cin-' + id);
  if (!input || !input.value.trim()) return;
  try {
    await api(`/posts/${id}/comments`, { method: 'POST', body: { text: input.value.trim() } });
    input.value = '';
    // UI updates arrive via post:comment socket event
  } catch (err) {
    showToast('❌ ' + err.message);
  }
}

// ─── FRIENDS ─────────────────────────────────────────────
async function loadUsers() {
  const { users } = await api('/users');
  allUsersCache = users;
}

async function loadFriendRequests() {
  const [{ requests }, { suggestions }, { friends }] = await Promise.all([
    api('/friends/requests'),
    api('/friends/suggestions'),
    api('/friends'),
  ]);

  document.getElementById('req-count').textContent = requests.length;
  const reqBadge = document.getElementById('req-badge');
  reqBadge.textContent = requests.length;
  reqBadge.style.display = requests.length ? 'flex' : 'none';

  const reqHTML = requests.map((u) => `
    <div class="friend-req">
      <div class="avatar" style="background:${u.avatar_color}">${initials(u.name)}</div>
      <div class="friend-info"><div class="friend-name">${escapeHtml(u.name)}</div><div class="friend-mutual">${escapeHtml(u.bio || '')}</div></div>
      <div class="friend-btns">
        <button class="btn-accept" onclick="acceptReq(${u.friendship_id})">Confirm</button>
        <button class="btn-decline" onclick="declineReq(${u.friendship_id})">Delete</button>
      </div>
    </div>`).join('') || '<div class="empty-state">No pending requests</div>';

  document.getElementById('req-list').innerHTML = reqHTML;
  document.getElementById('sidebar-req-list').innerHTML = requests.slice(0, 3).map((u) => `
    <div class="friend-req">
      <div class="avatar" style="background:${u.avatar_color}">${initials(u.name)}</div>
      <div class="friend-info"><div class="friend-name">${escapeHtml(u.name)}</div></div>
      <div class="friend-btns">
        <button class="btn-accept" onclick="acceptReq(${u.friendship_id})">✓</button>
      </div>
    </div>`).join('');

  document.getElementById('suggestions-list').innerHTML = suggestions.map((u) => `
    <div class="friend-req">
      <div class="avatar" style="background:${u.avatar_color}">${initials(u.name)}</div>
      <div class="friend-info"><div class="friend-name">${escapeHtml(u.name)}</div><div class="friend-mutual">${escapeHtml(u.bio || '')}</div></div>
      <div class="friend-btns">
        <button class="btn-accept" onclick="sendFriendReq(${u.id})">+ Add</button>
      </div>
    </div>`).join('') || '<div class="empty-state">No suggestions right now</div>';

  document.getElementById('friends-list').innerHTML = friends.map((u) => `
    <div class="friend-req">
      <div class="avatar" style="background:${u.avatar_color}">${initials(u.name)}</div>
      <div class="friend-info"><div class="friend-name">${escapeHtml(u.name)}</div></div>
    </div>`).join('') || '<div class="empty-state">No friends yet</div>';

  document.getElementById('stat-friends').textContent = friends.length;
  renderChatUserList(friends);
}

async function sendFriendReq(userId) {
  try {
    await api('/friends/request/' + userId, { method: 'POST' });
    showToast('Friend request sent!');
    loadFriendRequests();
  } catch (err) {
    showToast('❌ ' + err.message);
  }
}

async function acceptReq(friendshipId) {
  try {
    await api('/friends/accept/' + friendshipId, { method: 'POST' });
    showToast('Friend request accepted! 🎉');
    loadFriendRequests();
  } catch (err) {
    showToast('❌ ' + err.message);
  }
}

async function declineReq(friendshipId) {
  try {
    await api('/friends/decline/' + friendshipId, { method: 'POST' });
    showToast('Request declined');
    loadFriendRequests();
  } catch (err) {
    showToast('❌ ' + err.message);
  }
}

function renderOnlineList() {
  const onlineFriends = allUsersCache.filter((u) => onlineUserIds.includes(u.id));
  document.getElementById('online-list').innerHTML = onlineFriends.map((u) => `
    <div class="avatar-wrap" title="${escapeHtml(u.name)}">
      <div class="avatar" style="background:${u.avatar_color}">${initials(u.name)}</div>
      <div class="online-dot"></div>
    </div>`).join('') || '<div class="empty-state" style="padding:8px 0">No one online</div>';
}

// ─── NOTIFICATIONS ───────────────────────────────────────
async function loadNotifications() {
  const { notifications } = await api('/notifications');
  const unread = notifications.filter((n) => !n.is_read).length;
  bumpNotifBadge(unread, true);
  document.getElementById('notif-list').innerHTML = notifications.map(notifHTML).join('') ||
    '<div class="empty-state">No notifications yet</div>';
}

function notifHTML(n) {
  const icons = { like: 'ti-heart', comment: 'ti-message-circle', friend_request: 'ti-user-plus', friend_accept: 'ti-user-check', share: 'ti-share' };
  return `<div class="notif-item ${n.is_read ? '' : 'unread'}" onclick="markRead(${n.id}, this)">
    <div class="notif-icon ${n.type}"><i class="ti ${icons[n.type] || 'ti-bell'}"></i></div>
    <div style="flex:1">
      <div class="notif-text">${escapeHtml(n.message)}</div>
      <div class="notif-time">${timeAgo(n.created_at)}</div>
    </div>
  </div>`;
}

function prependNotif(n) {
  const list = document.getElementById('notif-list');
  const empty = list.querySelector('.empty-state');
  if (empty) empty.remove();
  list.insertAdjacentHTML('afterbegin', notifHTML(n));
}

function bumpNotifBadge(delta, isAbsolute = false) {
  const el1 = document.getElementById('notif-badge');
  const el2 = document.getElementById('notif-badge2');
  const current = isAbsolute ? 0 : Number(el1.textContent || 0);
  const next = isAbsolute ? delta : current + delta;
  [el1, el2].forEach((el) => {
    el.textContent = next;
    el.style.display = next > 0 ? 'flex' : 'none';
  });
}

async function markRead(id, el) {
  el.classList.remove('unread');
  await api(`/notifications/${id}/read`, { method: 'POST' });
  const remaining = document.querySelectorAll('.notif-item.unread').length;
  bumpNotifBadge(remaining, true);
}

let notifOpen = false;
function toggleNotif() {
  notifOpen = !notifOpen;
  document.getElementById('notif-panel').classList.toggle('show', notifOpen);
}

// ─── MOBILE SIDEBAR (hamburger menu) ────────────────────
function toggleSidebar(forceClose) {
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  const shouldOpen = forceClose === true ? false : !sidebar.classList.contains('open');
  sidebar.classList.toggle('open', shouldOpen);
  overlay.classList.toggle('show', shouldOpen);
}

// ─── MESSAGES ────────────────────────────────────────────
function renderChatUserList(friends) {
  const list = friends || allUsersCache;
  document.getElementById('chat-user-list').innerHTML = list.map((u) => `
    <div class="chat-user-item ${activeChatUserId === u.id ? 'active' : ''}" onclick="openChat(${u.id}, '${escapeHtml(u.name)}', '${u.avatar_color}')">
      <div class="avatar-wrap">
        <div class="avatar" style="width:30px;height:30px;font-size:11px;background:${u.avatar_color}">${initials(u.name)}</div>
        ${onlineUserIds.includes(u.id) ? '<div class="online-dot"></div>' : ''}
      </div>
      <div class="chat-user-name">${escapeHtml(u.name)}</div>
    </div>`).join('');
}

async function openChat(userId, name, color) {
  activeChatUserId = userId;
  document.getElementById('chat-header').textContent = name;
  document.getElementById('msg-input').disabled = false;
  renderChatUserList();

  const { messages } = await api('/messages/' + userId);
  document.getElementById('messages-list').innerHTML = messages.map(messageRowHTML).join('') ||
    '<div class="empty-state">Say hello 👋</div>';
  scrollMessagesToBottom();

  const input = document.getElementById('msg-input');
  input.oninput = () => {
    if (!socket) return;
    socket.emit('typing:start', { toUserId: activeChatUserId });
    clearTimeout(typingTimeout);
    typingTimeout = setTimeout(() => socket.emit('typing:stop', { toUserId: activeChatUserId }), 1500);
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') sendMsg(); };
}

function messageRowHTML(m) {
  const mine = m.sender_id === ME.id;
  return `<div class="msg-bubble-row ${mine ? 'me' : ''}">
    <div class="msg-bubble">${escapeHtml(m.text)}
      <div class="msg-time">${timeAgo(m.created_at)}</div>
    </div>
  </div>`;
}

function appendMessage(m) {
  const empty = document.querySelector('#messages-list .empty-state');
  if (empty) empty.remove();
  document.getElementById('messages-list').insertAdjacentHTML('beforeend', messageRowHTML(m));
  scrollMessagesToBottom();
}

function scrollMessagesToBottom() {
  const el = document.getElementById('messages-list');
  el.scrollTop = el.scrollHeight;
}

async function sendMsg() {
  const input = document.getElementById('msg-input');
  const text = input.value.trim();
  if (!text || !activeChatUserId) return;
  input.value = '';
  try {
    const { message } = await api('/messages/' + activeChatUserId, { method: 'POST', body: { text } });
    appendMessage(message);
  } catch (err) {
    showToast('❌ ' + err.message);
  }
}

// ─── PROFILE ─────────────────────────────────────────────
async function loadProfile() {
  document.getElementById('profile-avatar-lg').style.background = ME.avatar_color;
  document.getElementById('profile-avatar-lg').textContent = initials(ME.name);
  document.getElementById('profile-name').textContent = ME.name;
  document.getElementById('profile-bio').textContent = ME.bio || 'No bio yet';

  const { posts } = await api('/users/' + ME.id + '/posts');
  document.getElementById('stat-posts').textContent = posts.length;
  document.getElementById('profile-posts').innerHTML = posts.map(postHTML).join('') ||
    '<div class="empty-state">No posts yet. Share something!</div>';
}

// ─── VIEW SWITCHING ──────────────────────────────────────
function showView(v) {
  ['feed', 'profile', 'friends', 'messages'].forEach((name) => {
    const el = document.getElementById(name + '-view');
    if (el) el.style.display = name === v ? 'block' : 'none';
  });
  const titles = { feed: 'Home', profile: 'Your Profile', friends: 'Friends', messages: 'Messages' };
  document.getElementById('view-title').textContent = titles[v] || v;
  document.querySelectorAll('.nav-item').forEach((el) => {
    const label = el.textContent.trim();
    el.classList.toggle('active', label.startsWith(titles[v]));
  });
  toggleSidebar(true); // auto-close mobile drawer after navigating

  if (v === 'profile') loadProfile();
  if (v === 'friends') loadFriendRequests();
}

// ─── SEARCH ──────────────────────────────────────────────
let searchTimeout = null;
function handleSearch(value) {
  clearTimeout(searchTimeout);
  searchTimeout = setTimeout(async () => {
    const { posts } = await api('/posts');
    const q = value.toLowerCase().trim();
    const filtered = q ? posts.filter((p) => p.text.toLowerCase().includes(q) || p.user.name.toLowerCase().includes(q)) : posts;
    document.getElementById('posts-list').innerHTML = filtered.map(postHTML).join('') ||
      `<div class="empty-state">No posts match "${escapeHtml(value)}"</div>`;
  }, 300);
}

// ─── UTILITIES ───────────────────────────────────────────
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

function timeAgo(dateStr) {
  const diff = (Date.now() - new Date(dateStr + 'Z').getTime()) / 1000;
  if (diff < 60) return 'Just now';
  if (diff < 3600) return Math.floor(diff / 60) + ' min ago';
  if (diff < 86400) return Math.floor(diff / 3600) + ' hr ago';
  return Math.floor(diff / 86400) + ' days ago';
}

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2500);
}
