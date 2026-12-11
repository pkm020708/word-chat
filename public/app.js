// ===== Word 위장 채팅 — 클라이언트 =====
(() => {
  const $ = (id) => document.getElementById(id);

  const homeScreen = $('home-screen');
  const chatScreen = $('chat-screen');
  const roomList = $('room-list');
  const pagesContainer = $('pages-container');
  const documentArea = $('document-area');
  const docTitle = $('doc-title');
  const saveState = $('save-state');
  const onlineIndicator = $('online-indicator');
  const onlineCount = $('online-count');
  const pageCount = $('page-count');
  const wordCount = $('word-count');
  const toastEl = $('toast');

  // 내 브라우저 고유 ID (이름 대신 글머리 기호로 구분하는 데 씀)
  const cid = (() => {
    let v = safeGet('wc-cid');
    if (!v || !/^[A-Za-z0-9_-]{8,40}$/.test(v)) {
      const a = new Uint8Array(12);
      crypto.getRandomValues(a);
      v = Array.from(a, (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'[b & 63]).join('');
      safeSet('wc-cid', v);
    }
    return v;
  })();

  let room = null;        // { id, name }
  let messages = [];
  let myBullet = '○';
  let es = null;          // EventSource

  // ---------- 저장소 도우미 ----------
  function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

  function getRecent() {
    try { return JSON.parse(safeGet('wc-recent') || '[]'); } catch { return []; }
  }
  function addRecent(r) {
    const list = getRecent().filter((x) => x.id !== r.id);
    list.unshift({ id: r.id, name: r.name, ts: Date.now() });
    safeSet('wc-recent', JSON.stringify(list.slice(0, 20)));
  }
  function removeRecent(id) {
    safeSet('wc-recent', JSON.stringify(getRecent().filter((x) => x.id !== id)));
  }

  // ---------- 공통 ----------
  // 응답이 없는 연결에 영원히 매달리지 않도록 모든 요청에 제한 시간
  function tfetch(url, opts = {}, ms = 8000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    return fetch(url, { cache: 'no-store', ...opts, signal: ctl.signal }).finally(() => clearTimeout(t));
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }

  function timeAgo(ts) {
    const diff = Date.now() - ts;
    const m = Math.floor(diff / 60000);
    if (m < 1) return '방금 전';
    if (m < 60) return `${m}분 전`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}시간 전`;
    const d = Math.floor(h / 24);
    if (d < 7) return `${d}일 전`;
    return new Date(ts).toLocaleDateString('ko-KR');
  }

  const wordIcon = `<svg viewBox="0 0 32 32" width="26" height="26">
    <rect x="2" y="2" width="28" height="28" rx="3" fill="#2b579a"/>
    <text x="8.5" y="22" font-size="16" fill="white" font-weight="bold" font-family="Arial">W</text></svg>`;

  // ---------- 홈 화면 ----------
  const fakeFiles = [
    { name: '2026년 하반기 사업계획(안)_v3.docx', path: '문서 » 기획', date: '어제 오후 6:12' },
    { name: '주간업무보고_12월2주차.docx', path: '바탕 화면 » 업무보고', date: '월 오전 9:03' },
    { name: '회의록_20261208_전략회의.docx', path: '문서 » 회의록', date: '월 오후 4:47' },
    { name: '고객사 제안서_최종_진짜최종.docx', path: '다운로드', date: '11월 28일' },
    { name: '연말정산 증빙서류 목록.docx', path: '문서', date: '11월 21일' },
  ];

  function renderHome() {
    const recent = getRecent();
    const rows = [];
    recent.forEach((r) => {
      rows.push(`
        <div class="doc-item real" data-id="${escapeHtml(r.id)}">
          <div class="doc-icon">${wordIcon}</div>
          <div class="doc-info"><div class="doc-name">${escapeHtml(r.name)}</div>
          <div class="doc-path">OneDrive » 문서</div></div>
          <div class="doc-date">${timeAgo(r.ts)}</div>
        </div>`);
    });
    fakeFiles.forEach((f) => {
      rows.push(`
        <div class="doc-item">
          <div class="doc-icon">${wordIcon}</div>
          <div class="doc-info"><div class="doc-name">${escapeHtml(f.name)}</div>
          <div class="doc-path">${escapeHtml(f.path)}</div></div>
          <div class="doc-date">${escapeHtml(f.date)}</div>
        </div>`);
    });
    roomList.innerHTML = rows.join('');
  }

  roomList.addEventListener('click', (e) => {
    const item = e.target.closest('.doc-item.real');
    if (item) openRoom(item.dataset.id, true);
  });

  function showHome(push = true) {
    closeStream();
    room = null;
    messages = [];
    chatScreen.classList.remove('active');
    homeScreen.classList.add('active');
    onlineIndicator.style.display = 'none';
    docTitle.textContent = '문서1';
    pageCount.textContent = '1/1 페이지';
    wordCount.textContent = '0개 단어';
    document.title = '문서1 - 호환성 모드 - Word';
    if (push && location.pathname !== '/') history.pushState({}, '', '/');
    renderHome();
  }

  // ---------- 문서(채팅방) 열기 ----------
  async function openRoom(id, push) {
    const known = getRecent().find((x) => x.id === id);
    const nameQ = known ? `&name=${encodeURIComponent(known.name)}` : '';
    let data = null;
    // 잠들어 있던 무료 서버가 깨어나는 동안(최대 1~2분) 계속 다시 시도
    for (let i = 0; i < 60 && !data; i++) {
      try {
        const r = await tfetch(`/api/rooms/${encodeURIComponent(id)}?cid=${cid}${nameQ}&bullet=${encodeURIComponent(safeGet('wc-b-' + id) || '')}`);
        if (r.status === 410) return roomDeleted(id);
        if (r.ok) data = await r.json();
      } catch {}
      if (!data) {
        saveState.textContent = '· 문서 여는 중...';
        await new Promise((res) => setTimeout(res, 2000));
      }
    }
    if (!data) {
      toast('서버에 연결할 수 없습니다.');
      return;
    }

    room = { id: data.id, name: data.name };
    messages = data.messages || [];
    myBullet = data.myBullet || '○';
    safeSet('wc-b-' + data.id, myBullet);
    addRecent(room);

    if (push) history.pushState({}, '', '/room/' + room.id);
    homeScreen.classList.remove('active');
    chatScreen.classList.add('active');
    onlineIndicator.style.display = 'flex';
    docTitle.textContent = room.name;
    document.title = room.name + ' - 호환성 모드 - Word';

    renderAllPages();
    scrollToInput(false);
    focusInput();
    openStream();
  }

  // ---------- 실시간 스트림 + 끊김 자동 복구 ----------
  // 원인별 대책
  //  1) 오래 조용하면 중간 프록시가 연결을 끊음 → 서버가 15초마다 ping, 45초간 아무 신호 없으면 스스로 재연결
  //  2) 다른 창/탭에 오래 있으면 브라우저가 연결·타이머를 멈춤 → 화면으로 돌아오는 순간 즉시 점검·재연결·놓친 메시지 동기화
  //  3) 무료 서버가 잠들었다 깨면 방이 사라짐 → 같은 ID로 방을 다시 만들고, 내 화면에 남은 대화로 복구
  //  4) 끊긴 사이에 보낸 메시지 → 보관해 두었다가 연결되면 다시 전송 (중복 없음)
  const STALE_MS = 45000;
  // 서버의 '빈 방 삭제' 시간과 같게 (server.js 의 ROOM_IDLE_HOURS 를 바꾸면 여기도 같이)
  const ROOM_IDLE_MS = 5 * 60 * 60 * 1000;
  let lastContact = Date.now(); // 서버와 마지막으로 연락된 시각

  // 5시간 규칙으로 삭제된 방: 내 화면과 기록에서도 지움
  function roomDeleted(id) {
    if (room && room.id === id) closeStream();
    removeRecent(id);
    try { localStorage.removeItem('wc-b-' + id); } catch {}
    for (let i = outbox.length - 1; i >= 0; i--) if (outbox[i].roomId === id) outbox.splice(i, 1);
    if (!room || room.id === id) {
      showHome();
      toast('아무도 없는 시간이 길어 문서가 삭제되었습니다.');
    }
  }
  let lastBeat = 0;
  let retryTimer = null;
  let retryDelay = 1000;
  let connectTimer = null;

  function roomUrl(extra = '') {
    return `/api/rooms/${encodeURIComponent(room.id)}${extra}?cid=${cid}&name=${encodeURIComponent(room.name)}`;
  }

  function setConn(ok) {
    if (ok) {
      saveState.textContent = outbox.length ? '· 저장 중...' : '· 저장됨';
    } else {
      saveState.textContent = '· 다시 연결하는 중...';
    }
  }

  function openStream() {
    closeStream();
    if (!room) return;
    const roomId = room.id;
    const src = new EventSource(roomUrl('/events'));
    es = src;
    lastBeat = Date.now();
    // 죽은 연결을 브라우저가 재사용하면 응답이 영영 안 올 수 있음 → 8초 안에 안 열리면 다시 시도
    clearTimeout(connectTimer);
    connectTimer = setTimeout(() => {
      if (es === src && src.readyState !== EventSource.OPEN) {
        setConn(false);
        openStream();
      }
    }, 8000);

    src.addEventListener('open', () => {
      if (es !== src) return;
      clearTimeout(connectTimer);
      lastBeat = Date.now();
      lastContact = Date.now();
      retryDelay = 1000;
      setConn(true);
      // 끊겨 있던 동안 놓친 메시지 받아오고, 못 보낸 메시지 보내기
      resync(roomId);
      flushOutbox();
    });

    src.addEventListener('ping', () => { lastBeat = lastContact = Date.now(); });
    src.addEventListener('resync', () => { lastBeat = Date.now(); resyncFull(roomId); });

    src.addEventListener('message', (e) => {
      lastBeat = Date.now();
      const msg = JSON.parse(e.data);
      if (messages.some((m) => m.id === msg.id)) return;
      appendMessage(msg);
    });

    src.addEventListener('count', (e) => {
      lastBeat = Date.now();
      onlineCount.textContent = JSON.parse(e.data);
    });

    src.addEventListener('error', () => {
      if (es !== src) return;
      setConn(false);
      resync(roomId); // 방이 삭제된 거면 여기서 알아챔
      // 브라우저가 자동 재연결을 포기한 경우(CLOSED) 직접 다시 연결
      if (src.readyState === EventSource.CLOSED) scheduleReconnect();
    });
  }

  function closeStream() {
    if (es) { es.close(); es = null; }
    clearTimeout(connectTimer);
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function scheduleReconnect() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (room) openStream(); }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  }

  // 서버 기록과 내 화면 기록을 합침
  async function resync(roomId) {
    if (!room || room.id !== roomId) return;
    try {
      const r = await tfetch(roomUrl() + `&bullet=${encodeURIComponent(myBullet)}`);
      if (r.status === 410) return roomDeleted(roomId);
      if (!r.ok || !room || room.id !== roomId) return;
      const d = await r.json();
      if (d.myBullet) myBullet = d.myBullet;
      const server = d.messages || [];

      // 5시간 넘게 서버와 연락이 끊겨 있었다면(노트북 덮어둠 등) 그 사이 방이 지워졌을 수 있으므로
      // 내 화면의 옛 기록으로 되살리지 않고 서버 기록만 따름
      const longAway = Date.now() - lastContact > ROOM_IDLE_MS;
      lastContact = Date.now();
      if (longAway) {
        messages = server.slice();
        renderAllPages();
        scrollToInput(false);
        return;
      }

      // 서버가 재시작돼서 기록이 빠졌으면, 내 화면에 남은 대화로 서버를 복구
      const onServer = new Set(server.map((m) => m.id));
      const missing = messages.filter((m) => !onServer.has(m.id));
      if (missing.length) {
        tfetch(roomUrl('/restore'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: room.name, messages: missing }),
        }, 20000).catch(() => {});
      }

      const byId = new Map(messages.map((m) => [m.id, m]));
      let changed = false;
      for (const m of server) {
        if (!byId.has(m.id)) { byId.set(m.id, m); changed = true; }
      }
      if (changed) {
        messages = [...byId.values()].sort((a, b) => a.ts - b.ts);
        renderAllPages();
        scrollToInput(false);
      }
    } catch {}
  }

  // 복구 후 소제목까지 서버 기준으로 맞춤
  async function resyncFull(roomId) {
    try {
      const r = await tfetch(roomUrl());
      if (r.status === 410) return roomDeleted(roomId);
      if (!r.ok || !room || room.id !== roomId) return;
      const d = await r.json();
      const local = new Map(messages.map((m) => [m.id, m]));
      for (const m of d.messages || []) local.set(m.id, m);
      messages = [...local.values()].sort((a, b) => a.ts - b.ts);
      renderAllPages();
      scrollToInput(false);
    } catch {}
  }

  // 연결 상태 점검 (백그라운드 탭에선 타이머가 느려지지만, 돌아오면 아래 이벤트로 즉시 점검)
  function checkConnection(force) {
    if (!room) return;
    const dead = !es || es.readyState === EventSource.CLOSED;
    // 화면으로 돌아온 순간엔 더 엄격하게(신호가 25초 이상 없었으면 바로 재연결)
    const stale = Date.now() - lastBeat > (force ? 25000 : STALE_MS);
    if (dead || stale) {
      setConn(false);
      retryDelay = 1000;
      openStream();
    } else if (force) {
      resync(room.id);
      flushOutbox();
    }
  }

  setInterval(() => checkConnection(false), 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkConnection(true); });
  window.addEventListener('focus', () => checkConnection(true));
  window.addEventListener('online', () => checkConnection(true));
  window.addEventListener('pageshow', (e) => { if (e.persisted) checkConnection(true); });

  // 창이 열려 있는 동안 무료 서버가 잠들지 않도록 가볍게 깨워 둠
  setInterval(() => { if (room) tfetch('/healthz').catch(() => {}); }, 4 * 60 * 1000);

  // ---------- 페이지 그리기 ----------
  function lineHtml(msg) {
    return `<span class="msg-bullet">${escapeHtml(msg.bullet || '○')}</span><span class="msg-text">${msg.text}</span>`;
  }

  function buildNodes(msg) {
    const nodes = [];
    const line = document.createElement('div');
    line.className = 'msg-line';
    line.innerHTML = lineHtml(msg);
    nodes.push(line);
    return nodes;
  }

  function newPage() {
    const page = document.createElement('div');
    page.className = 'document-page';
    const content = document.createElement('div');
    content.className = 'page-content';
    const box = document.createElement('div');
    box.className = 'messages-container';
    content.appendChild(box);
    page.appendChild(content);
    pagesContainer.appendChild(page);
    return box;
  }

  function makeInputLine() {
    const line = document.createElement('div');
    line.className = 'input-line';
    line.id = 'input-line';
    line.innerHTML = `<span class="msg-bullet">${escapeHtml(myBullet)}</span><input type="text" id="chat-input" class="inline-input" autocomplete="off" spellcheck="false">`;
    return line;
  }

  // 페이지 본문이 넘치는지 (모바일처럼 높이가 자동이면 페이지를 나누지 않음)
  function overflows(box) {
    const content = box.parentElement;
    return content.clientHeight > 0 && box.scrollHeight > content.clientHeight;
  }

  // ---------- 페이지 여백 ----------
  // 대화 길이와 상관없이 항상 좁은 여백을 씀 (24px ≈ 0.6cm, Word 좁게=48px)
  // (예전처럼 길이에 따라 줄어들게 하려면 MARGIN_MAX 를 96 으로 바꾸면 됨)
  const PAGE_WIDTH = 794;
  const MARGIN_MAX = 24;
  const MARGIN_MIN = 24;
  const LINE_EXTRA = 20 + 14 + 10 + 6; // 들여쓰기 + 글머리 기호 + 간격 + 여유
  let currentMargin = MARGIN_MIN;
  const measureCtx = document.createElement('canvas').getContext('2d');
  const plain = document.createElement('div');

  function textWidth(msg) {
    plain.innerHTML = msg.text; // HTML 태그는 빼고 보이는 글자만 잼
    measureCtx.font = "13.33px '맑은 고딕', 'Malgun Gothic', sans-serif";
    return measureCtx.measureText(plain.textContent).width;
  }

  function computeMargin() {
    if (window.innerWidth <= 860) return 96; // 모바일 화면은 CSS 여백 그대로
    let longest = 0;
    for (const m of messages) longest = Math.max(longest, textWidth(m));
    const need = longest + LINE_EXTRA;
    const m = Math.floor((PAGE_WIDTH - need) / 2);
    return Math.max(MARGIN_MIN, Math.min(MARGIN_MAX, m));
  }

  function applyMargin() {
    const m = computeMargin();
    const changed = m !== currentMargin;
    currentMargin = m;
    document.documentElement.style.setProperty('--page-margin', m + 'px');
    return changed;
  }

  function renderAllPages() {
    applyMargin();
    const old = $('chat-input');
    const saved = old ? old.value : '';
    const hadFocus = old && document.activeElement === old;

    pagesContainer.innerHTML = '';
    let box = newPage();
    const input = makeInputLine();
    box.appendChild(input); // 입력 줄 높이까지 포함해서 넘침 판단

    for (const msg of messages) {
      const nodes = buildNodes(msg);
      nodes.forEach((n) => box.insertBefore(n, input));
      if (overflows(box) && box.children.length > nodes.length + 1) {
        box = newPage();
        nodes.forEach((n) => box.appendChild(n));
        box.appendChild(input);
      }
    }

    const newInput = $('chat-input');
    newInput.value = saved;
    if (hadFocus) newInput.focus();
    updateStatus();
  }

  function appendMessage(msg) {
    messages.push(msg);
    // 여백이 바뀌면 페이지 나눔을 처음부터 다시
    if (applyMargin()) {
      renderAllPages();
      scrollToInput(true);
      return;
    }
    const input = $('input-line');
    if (!input) return renderAllPages();
    let box = input.parentElement;
    const nodes = buildNodes(msg);
    nodes.forEach((n) => box.insertBefore(n, input));
    if (overflows(box)) {
      // 다음 페이지로 넘김 (입력 중인 내용과 포커스 유지)
      const field = $('chat-input');
      const hadFocus = document.activeElement === field;
      box = newPage();
      nodes.forEach((n) => box.appendChild(n));
      box.appendChild(input);
      if (hadFocus) field.focus();
    }
    updateStatus();
    scrollToInput(true);
  }

  function updateStatus() {
    const n = pagesContainer.querySelectorAll('.document-page').length;
    pageCount.textContent = `${n}/${n} 페이지`;
    const words = messages.reduce((s, m) => s + m.text.split(/\s+/).filter(Boolean).length, 0);
    wordCount.textContent = `${words.toLocaleString('ko-KR')}개 단어`;
  }

  function scrollToInput(smooth) {
    requestAnimationFrame(() => {
      const line = $('input-line');
      if (line) line.scrollIntoView({ block: 'nearest', behavior: smooth ? 'smooth' : 'auto' });
    });
  }

  function focusInput() {
    setTimeout(() => { const i = $('chat-input'); if (i) i.focus(); }, 50);
  }

  // ---------- 보내기 ----------
  let composing = false;
  document.addEventListener('compositionstart', (e) => { if (e.target.id === 'chat-input') composing = true; });
  document.addEventListener('compositionend', (e) => { if (e.target.id === 'chat-input') composing = false; });

  // 보낼 메시지 보관함: 끊겨 있어도 입력은 그대로 받고, 연결되면 순서대로 전송
  const outbox = [];
  let flushing = false;

  function randomId() {
    const a = new Uint8Array(9);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'[b & 63]).join('');
  }

  function send(text) {
    outbox.push({ roomId: room.id, name: room.name, bullet: myBullet, id: randomId(), text });
    flushOutbox();
  }

  async function flushOutbox() {
    if (flushing) return;
    flushing = true;
    saveState.textContent = '· 저장 중...';
    try {
      while (outbox.length) {
        const item = outbox[0];
        let ok = false;
        try {
          const r = await tfetch(`/api/rooms/${encodeURIComponent(item.roomId)}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cid, id: item.id, text: item.text, name: item.name, bullet: item.bullet }),
          });
          ok = r.ok;
          if (r.status === 410) { outbox.shift(); roomDeleted(item.roomId); continue; }
        } catch {}
        if (!ok) {
          setConn(false);
          setTimeout(flushOutbox, 2000);
          return;
        }
        outbox.shift();
      }
      saveState.textContent = '· 저장됨';
    } finally {
      flushing = false;
    }
  }

  document.addEventListener('keydown', (e) => {
    // Esc: 어디서든 즉시 홈(파일 목록)으로 — 급할 때 숨기기
    if (e.key === 'Escape') {
      if ($('new-room-modal').classList.contains('show')) return hideModal();
      if ($('share-modal').classList.contains('show')) return $('share-modal').classList.remove('show');
      if (room) { e.preventDefault(); return showHome(); }
    }
    // Ctrl/Cmd + S: 진짜 Word처럼 '저장됨' 표시
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveState.textContent = '· 저장됨';
      toast('문서가 저장되었습니다.');
      return;
    }
    if (e.target.id === 'chat-input' && e.key === 'Enter' && !composing && !e.isComposing) {
      e.preventDefault();
      const text = e.target.value.trim();
      if (text && room) {
        e.target.value = '';
        send(text);
      }
    }
  });

  documentArea.addEventListener('click', (e) => {
    if (room && !window.getSelection().toString()) focusInput();
  });

  // ---------- 버튼 ----------
  $('btn-home').addEventListener('click', () => showHome());
  document.querySelectorAll('.ribbon-tab[data-act="home"]').forEach((t) => t.addEventListener('click', () => showHome()));

  // 새 문서
  const modal = $('new-room-modal');
  const nameInput = $('room-name-input');
  function showModal() { modal.classList.add('show'); nameInput.value = ''; setTimeout(() => nameInput.focus(), 30); }
  function hideModal() { modal.classList.remove('show'); }
  $('new-doc-card').addEventListener('click', showModal);
  $('modal-cancel').addEventListener('click', hideModal);
  modal.addEventListener('click', (e) => { if (e.target === modal) hideModal(); });
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) $('modal-create').click(); });
  $('modal-create').addEventListener('click', async () => {
    const name = nameInput.value.trim();
    hideModal();
    try {
      const r = await tfetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!r.ok) throw new Error();
      const d = await r.json();
      openRoom(d.id, true);
    } catch {
      toast('문서를 만들지 못했습니다.');
    }
  });

  // 공유
  const shareModal = $('share-modal');
  const shareLink = $('share-link');
  $('btn-share').addEventListener('click', () => {
    if (!room) return;
    shareLink.value = `${location.origin}/room/${room.id}`;
    shareModal.classList.add('show');
    shareLink.select();
  });
  $('share-copy').addEventListener('click', async () => {
    shareLink.select();
    try { await navigator.clipboard.writeText(shareLink.value); } catch { document.execCommand('copy'); }
    $('share-copy').textContent = '복사됨!';
    setTimeout(() => { $('share-copy').textContent = '복사'; }, 1500);
  });
  $('share-close').addEventListener('click', () => shareModal.classList.remove('show'));
  shareModal.addEventListener('click', (e) => { if (e.target === shareModal) shareModal.classList.remove('show'); });

  // 링크로 열기
  function openFromText() {
    const v = $('open-input').value.trim();
    const m = v.match(/room\/([A-Za-z0-9_-]+)/) || v.match(/^([A-Za-z0-9_-]{6,})$/);
    if (!m) return toast('올바른 링크가 아닙니다.');
    $('open-input').value = '';
    openRoom(m[1], true);
  }
  $('open-btn').addEventListener('click', openFromText);
  $('open-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') openFromText(); });

  // ---------- 주소에 따라 시작 ----------
  function route() {
    const m = location.pathname.match(/^\/room\/([A-Za-z0-9_-]+)$/);
    if (m) openRoom(m[1], false);
    else showHome(false);
  }
  window.addEventListener('popstate', route);
  route();
})();
