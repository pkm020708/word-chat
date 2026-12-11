// Word 위장 채팅 서버 — 외부 의존성 없음 (Node.js 18+)
// 실시간 전송: Server-Sent Events (GET 스트림) + POST 로 메시지 전송

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'rooms.json');

const MAX_MESSAGES = 1000;       // 방마다 보관할 최대 메시지 수
const MAX_BODY = 10 * 1024 * 1024; // 요청 본문 최대 크기 (10MB, 대화 복구용 여유)
const PING_MS = 15000;           // 연결 유지 신호 주기 (프록시가 조용한 연결을 끊지 않도록)
// 방에 아무도 없는 상태가 이 시간만큼 이어지면 방과 대화 기록을 완전히 삭제 (기본 5시간)
const ROOM_IDLE_MS = Number(process.env.ROOM_IDLE_HOURS || 5) * 60 * 60 * 1000;
const TOMBSTONE_MS = 1000 * 60 * 60 * 24 * 30; // 삭제된 방 ID는 30일간 기억해서 되살아나지 않게 함

// 참여자마다 다른 글머리 기호를 줘서, 이름 없이도 누가 말했는지 구분
const BULLETS = ['○', '●', '■', '□', '◆', '◇', '▶', '▷', '★', '☆', '◎', '▣', '♦', '▪', '►', '◈'];

/** @type {Map<string, any>} */
const rooms = new Map();
/** 삭제된 방 ID → 삭제 시각 */
const deleted = new Map();

// ---------- 저장/불러오기 ----------
function loadRooms() {
  try {
    const file = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const raw = Array.isArray(file) ? file : file.rooms || [];
    for (const [id, t] of Object.entries(file.deleted || {})) deleted.set(id, t);
    for (const r of raw) {
      rooms.set(r.id, {
        id: r.id,
        name: r.name,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt || r.createdAt,
        // 꺼질 때 비어 있던 방은 그때부터, 사람이 있던 방(재배포 등)은 지금부터 5시간을 셈
        emptySince: r.emptySince || Date.now(),
        messages: r.messages || [],
        bullets: new Map(Object.entries(r.bullets || {})),
        clients: new Set(),
      });
    }
    console.log(`[load] ${rooms.size}개 방 불러옴`);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[load] 실패:', e.message);
  }
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const out = [...rooms.values()].map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      emptySince: r.clients.size === 0 ? r.emptySince : null,
      messages: r.messages,
      bullets: Object.fromEntries(r.bullets),
    }));
    const data = { rooms: out, deleted: Object.fromEntries(deleted) };
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(data), (err) => {
      if (err) return console.error('[save] 실패:', err.message);
      fs.rename(tmp, DATA_FILE, () => {});
    });
  }, 1000);
}

function deleteRoom(room) {
  for (const c of room.clients) c.res.end();
  rooms.delete(room.id);
  deleted.set(room.id, Date.now());
  console.log(`[delete] ${room.id} (${room.name}) — ${+(ROOM_IDLE_MS / 3600000).toFixed(2)}시간 동안 아무도 없어서 삭제, 메시지 ${room.messages.length}개 지움`);
}

function sweep() {
  const now = Date.now();
  let changed = false;
  for (const r of rooms.values()) {
    if (r.clients.size === 0 && r.emptySince && now - r.emptySince >= ROOM_IDLE_MS) {
      deleteRoom(r);
      changed = true;
    }
  }
  for (const [id, t] of deleted) {
    if (now - t > TOMBSTONE_MS) { deleted.delete(id); changed = true; }
  }
  if (changed) scheduleSave();
}
setInterval(sweep, Math.max(1000, Math.min(60 * 1000, ROOM_IDLE_MS / 10)));

// ---------- 도우미 ----------
function newId() {
  return crypto.randomBytes(8).toString('base64url');
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

const validCid = (cid) => typeof cid === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(cid);
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(id);

function docName(name) {
  let n = String(name ?? '').trim() || '새 문서';
  if (!/\.docx?$/i.test(n)) n += '.docx';
  return n;
}

function makeRoom(id, name) {
  const now = Date.now();
  const room = { id, name: docName(name), createdAt: now, updatedAt: now, emptySince: now, messages: [], bullets: new Map(), clients: new Set() };
  rooms.set(id, room);
  scheduleSave();
  return room;
}

// 서버가 재시작(무료 서버 잠듦/재배포)되어 방이 사라졌어도, 링크가 죽지 않도록 같은 ID로 다시 만든다
// 단, 5시간 규칙으로 삭제된 방은 되살리지 않음 (null 반환 → 410)
function getOrCreateRoom(id, name) {
  if (deleted.has(id)) return null;
  return rooms.get(id) || makeRoom(id, name);
}

function bulletFor(room, cid, wanted) {
  if (!room.bullets.has(cid)) {
    const taken = new Set(room.bullets.values());
    let b = typeof wanted === 'string' && wanted.length <= 4 && !taken.has(wanted) ? wanted : null;
    if (!b) b = BULLETS.find((x) => !taken.has(x)) || BULLETS[room.bullets.size % BULLETS.length];
    room.bullets.set(cid, b);
  }
  return room.bullets.get(cid);
}

function broadcast(room, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of room.clients) c.res.write(payload);
}

function onlineCount(room) {
  return new Set([...room.clients].map((c) => c.cid)).size;
}

const KST = 9 * 3600e3;
const dayKey = (t) => new Date(t + KST).toISOString().slice(0, 10);
function headingFor(t) {
  const d = new Date(t + KST);
  return `${d.getUTCFullYear()}년 ${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`;
}

// ---------- 정적 파일 ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveFile(res, file) {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) return sendJson(res, 404, { error: 'not found' });
  fs.readFile(full, (err, buf) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

// ---------- 라우터 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  try {
    // 화면
    if (req.method === 'GET' && (p === '/' || /^\/room\/[A-Za-z0-9_-]+$/.test(p))) {
      return serveFile(res, 'index.html');
    }
    if (req.method === 'GET' && ['/style.css', '/app.js'].includes(p)) {
      return serveFile(res, p.slice(1));
    }
    if (p === '/healthz') {
      return sendJson(res, 200, { ok: true, rooms: rooms.size, deleted: deleted.size });
    }

    // 방 만들기
    if (req.method === 'POST' && p === '/api/rooms') {
      const body = await readBody(req);
      const room = makeRoom(newId(), body.name);
      return sendJson(res, 201, { id: room.id, name: room.name });
    }

    const m = p.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)(\/events|\/messages|\/restore)?$/);
    if (m && validId(m[1])) {
      const id = m[1];
      const sub = m[2];

      // 방 정보 + 지난 메시지
      if (req.method === 'GET' && !sub) {
        const room = getOrCreateRoom(id, url.searchParams.get('name'));
        if (!room) return sendJson(res, 410, { error: 'deleted' });
        const cid = url.searchParams.get('cid');
        return sendJson(res, 200, {
          id: room.id,
          name: room.name,
          messages: room.messages,
          myBullet: validCid(cid) ? bulletFor(room, cid, url.searchParams.get('bullet')) : null,
        });
      }

      // 실시간 스트림 (SSE)
      if (req.method === 'GET' && sub === '/events') {
        const cid = url.searchParams.get('cid');
        if (!validCid(cid)) return sendJson(res, 400, { error: 'bad cid' });
        const room = getOrCreateRoom(id, url.searchParams.get('name'));
        if (!room) return sendJson(res, 410, { error: 'deleted' });
        req.socket.setKeepAlive(true, 10000);
        req.socket.setTimeout(0);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 1000\n\n');
        const client = { cid, res };
        room.clients.add(client);
        room.emptySince = null;
        broadcast(room, 'count', onlineCount(room));
        // 클라이언트가 '살아있음'을 확인할 수 있게 주기적으로 신호를 보냄
        const ping = setInterval(() => res.write(`event: ping\ndata: ${Date.now()}\n\n`), PING_MS);
        req.on('close', () => {
          clearInterval(ping);
          room.clients.delete(client);
          if (room.clients.size === 0) {
            room.emptySince = Date.now();
            scheduleSave();
          }
          broadcast(room, 'count', onlineCount(room));
        });
        return;
      }

      // 메시지 보내기
      if (req.method === 'POST' && sub === '/messages') {
        const body = await readBody(req);
        if (!validCid(body.cid)) return sendJson(res, 400, { error: 'bad cid' });
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(res, 400, { error: 'empty' });
        const room = getOrCreateRoom(id, body.name);
        if (!room) return sendJson(res, 410, { error: 'deleted' });

        // 재전송된 같은 메시지는 한 번만 저장
        const msgId = validId(body.id) ? body.id : newId();
        if (room.messages.some((x) => x.id === msgId)) return sendJson(res, 200, { ok: true, dup: true });

        const now = Date.now();
        const last = room.messages[room.messages.length - 1];
        const msg = { id: msgId, text, bullet: bulletFor(room, body.cid, body.bullet), ts: now };
        if (!last || dayKey(last.ts) !== dayKey(now)) msg.sectionHeading = headingFor(now);

        room.messages.push(msg);
        if (room.messages.length > MAX_MESSAGES) room.messages.splice(0, room.messages.length - MAX_MESSAGES);
        room.updatedAt = now;
        broadcast(room, 'message', msg);
        scheduleSave();
        return sendJson(res, 201, { ok: true });
      }

      // 대화 복구: 서버가 재시작돼서 기록이 비었을 때, 접속 중인 사람의 화면에 남은 기록으로 되살림
      if (req.method === 'POST' && sub === '/restore') {
        const body = await readBody(req);
        const room = getOrCreateRoom(id, body.name);
        if (!room) return sendJson(res, 410, { error: 'deleted' });
        if (Array.isArray(body.messages)) {
          const have = new Set(room.messages.map((x) => x.id));
          const add = body.messages
            .filter((x) => x && validId(x.id) && typeof x.text === 'string' && Number.isFinite(x.ts) && !have.has(x.id))
            .filter((x) => (have.has(x.id) ? false : have.add(x.id)))
            .map((x) => ({
              id: x.id,
              text: x.text,
              bullet: typeof x.bullet === 'string' ? x.bullet : '○',
              ts: x.ts,
              ...(x.sectionHeading ? { sectionHeading: String(x.sectionHeading) } : {}),
            }));
          if (add.length) {
            room.messages = room.messages.concat(add).sort((a, b) => a.ts - b.ts);
            // 날짜 소제목 다시 계산
            let prev = null;
            for (const x of room.messages) {
              if (!prev || dayKey(prev.ts) !== dayKey(x.ts)) x.sectionHeading = headingFor(x.ts);
              else delete x.sectionHeading;
              prev = x;
            }
            if (room.messages.length > MAX_MESSAGES) room.messages.splice(0, room.messages.length - MAX_MESSAGES);
            room.updatedAt = Date.now();
            scheduleSave();
            broadcast(room, 'resync', Date.now());
            console.log(`[restore] ${id}: ${add.length}개 메시지 복구`);
          }
        }
        return sendJson(res, 200, { ok: true, count: room.messages.length });
      }
    }

    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
});

// 오래 열려 있는 스트림이 Node 기본 타임아웃에 끊기지 않도록
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 120000;

loadRooms();
server.listen(PORT, () => console.log(`Word chat listening on http://localhost:${PORT}`));
