# Nexus — Full-Stack Social Networking Platform

A complete social networking platform built for the **Arch Technologies Web Development Internship — Task 4**.

Built with a real backend, a real database, and **real WebSocket connections** (via Socket.io) — not a simulation.

## Features

- 👤 **User profiles** — signup/login, bio, avatar, stats
- 📝 **Posts** — create, delete, with photo/video upload, privacy settings
- 💬 **Comments** — add comments, synced live to everyone viewing the post
- ❤️ **Likes** — toggle like/unlike, live count updates across all connected clients
- 🤝 **Friend requests** — send, accept, decline, with live notifications
- 🔔 **Notifications** — real-time push via WebSockets (likes, comments, friend requests/accepts)
- 🔒 **Privacy settings** — posts visible to Everyone / Friends only / Only me
- 📷 **Multimedia sharing** — real image/video upload and storage
- 💬 **Direct messages** — 1-to-1 chat with live delivery and typing indicators
- 🟢 **Online presence** — see which friends are online right now, live
- 🔍 **Search** — filter posts by content or author

## Tech Stack

| Layer | Technology |
|---|---|
| Backend server | Node.js + Express |
| Real-time layer | **Socket.io (real WebSockets)** |
| Database | SQLite (via `better-sqlite3`) |
| Authentication | JWT + bcrypt password hashing |
| File uploads | Multer |
| Frontend | Vanilla HTML / CSS / JavaScript |

## Project Structure

```
nexus-fullstack/
├── server/
│   ├── index.js        # Express + Socket.io server entry point
│   ├── routes.js        # All REST API endpoints
│   ├── auth.js           # JWT helpers + auth middleware
│   └── db.js              # SQLite schema + seed data
├── public/
│   ├── index.html       # Frontend markup (login + app shell)
│   ├── style.css          # All styling
│   ├── app.js               # Frontend logic, API calls, Socket.io client
│   └── uploads/               # Uploaded media (created automatically)
├── package.json
└── .gitignore
```

## Setup & Run

### 1. Install dependencies
```bash
npm install
```

### 2. Start the server
```bash
npm start
```

### 3. Open the app
Go to **http://localhost:3000** in your browser.

The SQLite database (`server/nexus.db`) is created automatically on first run, seeded with 5 demo accounts.

### Demo login
```
Email:    alex@nexus.com
Password: password123
```
(Other demo accounts: `sam@nexus.com`, `jordan@nexus.com`, `maya@nexus.com`, `chris@nexus.com` — same password)

### Testing real-time features
Open the app in **two different browser windows** (or one normal + one incognito), log in as two different users, and:
- Like/comment on a post in one window → see it update instantly in the other
- Send a friend request → see the notification arrive live on the other side
- Send a direct message → see it appear in real time, with typing indicators
- Watch the "Online Now" list update as users connect/disconnect

## How Real-Time Works

This project uses **actual Socket.io WebSocket connections**, not polling or `setInterval` simulation:

1. On login, the client connects to the server via `io({ auth: { token } })`.
2. The server authenticates the socket using the JWT and joins it to a personal room (`user_<id>`).
3. REST API actions (like, comment, friend request, message) trigger `io.emit(...)` or `io.to('user_X').emit(...)` calls on the server.
4. All connected clients receive these events instantly and update their UI without refreshing.

## Notes for Production

This is a fully working project, but for a production deployment you'd want to additionally consider:
- Environment-based secrets (`JWT_SECRET` is currently a dev default — set it via `.env`)
- A more scalable database (PostgreSQL/MongoDB) if expecting heavy concurrent load
- Cloud file storage (S3/Cloudinary) instead of local disk for uploads
- Rate limiting and input validation hardening
- HTTPS in front of the server (e.g. via a reverse proxy)

## License

MIT
