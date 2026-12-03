# منصة البناء المنهجي — Binaa Manhaji study platform

An unofficial, student-made study platform for the «البناء المنهجي» program: the program's daily lessons, courses,
review questions, memorization tracker and lecture transcripts in one place, with progress saved by a private link.

This repository is published **for transparency**: anyone can read exactly what the live site runs and what it
stores, or host their own copy. It holds the site's code, the study text exactly as the platform shows it, and the books, audio and photos the
site serves. It holds **no** Telegram exports, no group extractions and no student data.

## What the site stores
- Your progress lives in your browser. If you create a private link, the server keeps your progress under the
  **SHA-256 hash** of that link only; the link itself is never stored, so nobody (the host included) can recover it.
- No accounts, names, e-mails or phone numbers. No analytics scripts, no third-party trackers.
- Videos are embedded from YouTube; files from Google Drive open on Google's site.

## Run it
Requires Node.js 18+. No dependencies, no build step.

```bash
LINKS=1 SHARE_BUILD=1 PORT=3000 node server.js
```

Open http://localhost:3000. Progress is saved in `.data/` (set `DATA_DIR` to move it).

## Host it
Any machine or service that runs Node 18+ works (a VPS, Replit, Render, Fly.io…).

| Variable | Meaning |
|---|---|
| `PORT` | Port to listen on (default 3000). |
| `LINKS=1` | Turn on private links (progress synced across devices). |
| `SHARE_BUILD=1` | Public-site mode (turns off local-only owner tools). Always set it on a public host. |
| `DATA_DIR` | Where progress is stored on disk (default `.data/`). |
| `DATABASE_URL` | Optional PostgreSQL URL; used instead of disk when set. |
| `CANONICAL_HOST` | Your domain, e.g. `study.example.org` (canonical URLs, moves visitors from other addresses). |
| `TRUST_PROXY=1` | Set when behind a reverse proxy (correct client IPs for rate limits). |
| `PASSCODE` | Optional: one passcode for the whole site. |

Put HTTPS in front of it (a reverse proxy such as Caddy or nginx, or your host's own TLS).

**Media:** lectures are the program's own YouTube videos and some files open on Google Drive; books, audio and
photos the site serves itself are included here (about 850 MB), so a copy works as-is.

## Files
`index.html`, `lms.js`, `lms.css` (the app) · `server.js` (dependency-free server) · `pglite.js` (tiny PostgreSQL
client) · `qr.js` (QR codes drawn in the browser) · `sw.js` (offline support) · `curriculum.js`, `enrichment.js`,
`guide.js`, `quizzes.js`, `hifz.js`, `about.js` (study content as shown on the site) · `transcripts/` (lecture
captions) · `files/`, `media/`, `photos/`, `video_files/` (books, audio, images).

## License
Code: MIT. Books, lectures, recordings and texts: free to use and share for **non-commercial** purposes only,
with attribution to their authors. See [LICENSE](LICENSE).

## Disclaimer
This is not an official product of the program. The lessons, books and lectures belong to their authors and the
program; this site only organizes links to them for study.
