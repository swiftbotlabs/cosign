# Co-sign page build: status (builder, 2026-12-03)
Done
- server.mjs: node:http, PORT default 8891, refuses 8787; serves web/ (traversal + symlink + dotfile guards, MIME allowlist);
  GET /api/proposals, /api/proposals/:id (id /^p-[a-z0-9-]{1,40}$/); POST approve/reject -> 409 unless COSIGN_LIVE=1;
  PUBLIC=1 -> 403; JSON content-type + same-origin required; 4 KB body cap; 10 POST/min per address; CSP default-src 'self'.
  `async function cosign(record)` stub (and reject stub) throw 501: wire ScheduleSign/ScheduleDelete there.
- web/index.html, app.js, style.css, favicon.svg, fonts/ (Geist Sans/Mono, OFL-Geist.txt). textContent only.
  ?view=public hides Approve/Reject. Approve is also hidden if the record's guard verdict is not a clean pass.
- test/server.test.mjs (10 checks); package.json test = policy + hedera + reconcile + server (45 pass).
- scripts/shoot.mjs: screenshots to web/shots/ + 0 console errors / 0 off-host requests / no overflow gate.
Left / weak
- Awaiting fixture has schedule=null, so the confirm sheet shows "Scheduled transaction: not created yet".
- Topic link appears only if the record carries topic_id / trail_topic (fixtures have none).
- Page does not poll; reload to see a new status.
