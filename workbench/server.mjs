// 시험용 세션 작업대 (8740): 과제별 사이드바 + 대화 보기 + 필요할 때만 터미널. 127.0.0.1 전용.
import http from 'node:http';
import { readFileSync, writeFileSync, readdirSync, statSync, openSync, readSync, closeSync, existsSync, appendFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import pty from 'node-pty';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = +process.env.WB_PORT || 8740, HOST = `127.0.0.1:${PORT}`, ORIGIN = `http://${HOST}`;
const PROJ = join(homedir(), '.claude', 'projects');
const REG = join(homedir(), '.claude', 'sessions');
const TRASH = join(HERE, 'trash');
const GFILE = process.env.WB_GFILE || join(HERE, 'groups.json');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_AGE = 60 * 864e5, MAX_N = 300;

// 자식 claude가 이 서버를 띄운 세션에 묶이지 않게
const ENV = { ...process.env };
for (const k of Object.keys(ENV)) if (/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|MESSAGING_.*))$/.test(k)) delete ENV[k];

const readAt = (file, n, fromEnd) => {
  const size = statSync(file).size, len = Math.min(n, size), fd = openSync(file, 'r'), b = Buffer.alloc(len);
  readSync(fd, b, 0, len, fromEnd ? size - len : 0); closeSync(fd); return b.toString('utf8');
};
const un = v => { try { return JSON.parse('"' + v + '"'); } catch { return v; } };
const lastOf = (s, re) => { const m = [...s.matchAll(re)]; return m.length ? un(m.at(-1)[1]) : null; };
// 경로 비교용: /c/x → c:\x, 소문자, 끝 \ 제거
const norm = p => String(p || '').replace(/^\/([a-z])\//i, '$1:/').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

// 지금 열린 Claude 창: sessionId → 창 이름
function live() {
  const out = new Map();
  try { for (const f of readdirSync(REG)) if (f.endsWith('.json')) try { const j = JSON.parse(readFileSync(join(REG, f), 'utf8')); out.set(j.sessionId, j); } catch {} } catch {}
  return out;
}

// 세션 목록. 파일별로 mtime이 같으면 다시 읽지 않는다.
const META = new Map();
function sessions() {
  const now = Date.now(), files = [];
  for (const d of readdirSync(PROJ)) {
    let fs; try { fs = readdirSync(join(PROJ, d)); } catch { continue; }
    for (const f of fs) if (f.endsWith('.jsonl') && UUID.test(f.slice(0, -6))) {
      const p = join(PROJ, d, f); let m; try { m = statSync(p).mtimeMs; } catch { continue; }
      if (now - m < MAX_AGE) files.push({ p, id: f.slice(0, -6), m });
    }
  }
  files.sort((a, b) => b.m - a.m);
  const L = live();
  return files.slice(0, MAX_N).map(s => {
    let x = META.get(s.p);
    if (!x || x.m !== s.m) {
      const h = readAt(s.p, 65536, false), t = readAt(s.p, 65536, true);
      x = { m: s.m,
        cwd: un((h.match(/"cwd":"((?:[^"\\]|\\.)*)"/) || [, ''])[1]) || null,
        name: lastOf(t, /"customTitle":"((?:[^"\\]|\\.)*)"/g) ?? lastOf(h, /"customTitle":"((?:[^"\\]|\\.)*)"/g),
        first: ([...h.matchAll(/"type":"user","message":\{"role":"user","content":"((?:[^"\\]|\\.)*)"/g)].map(m => un(m[1]).trim()).find(v => v && !v.startsWith('<')) || '').slice(0, 80) };
      META.set(s.p, x);
    }
    const l = L.get(s.id), t = termOf(s.id);
    return { id: s.id, p: s.p, m: s.m, cwd: x.cwd, name: (l?.nameSource === 'user' && l.name) || x.name, first: x.first,
      live: !!l, busy: l?.status === 'busy', here: t ? t.key : null };
  }).filter(s => s.cwd);
}

// 과제 묶음: groups.json { groups:[{id,name,dirs:[],fold}], assign:{sessionId:groupId} }
function loadG() {
  try { return JSON.parse(readFileSync(GFILE, 'utf8')); } catch {}
  return { groups: [], assign: {} };  // 처음엔 미분류만. 과제는 화면의 "+ 과제"에서 폴더(git)와 함께 만든다
}
let G = loadG();
const saveG = () => writeFileSync(GFILE, JSON.stringify(G, null, 1));
// api.mjs에 넘기는 것들
const CTX = { HERE, ORIGIN, HOST, homedir, sessions: () => sessions(), live: () => live(), groups: () => G, saveG: () => saveG(), json: null };
// 세션의 과제: 직접 옮긴 것 > 폴더가 가장 길게 맞는 과제 > 미분류(null)
function groupOf(s) {
  const a = G.assign[s.id]; if (a === '-') return null; if (a && G.groups.some(g => g.id === a)) return a;
  const c = norm(s.cwd); let best = null, len = -1;
  for (const g of G.groups) for (const d of g.dirs || []) { const n = norm(d); if ((c === n || c.startsWith(n + '\\')) && n.length > len) { best = g.id; len = n.length; } }
  return best;
}

// 대화 기록: 끝에서 2MB만 읽어 사용자/Claude 글만 뽑는다
function logOf(p) {
  const t = readAt(p, 2 * 1024 * 1024, true), out = [];
  for (const line of t.split('\n')) {
    if (!line.startsWith('{')) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.isMeta || j.isSidechain) continue;
    const c = j.message?.content, at = j.timestamp;
    if (j.type === 'user') {
      const s = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : '';
      if (s && !/^<(command-|local-command|system-reminder)/.test(s.trim())) out.push({ who: 'me', text: s.slice(0, 4000), at });
    } else if (j.type === 'assistant' && Array.isArray(c)) {
      const s = c.filter(x => x.type === 'text').map(x => x.text).join('\n').trim();
      const tools = c.filter(x => x.type === 'tool_use').map(x => x.name);
      if (s) out.push({ who: 'claude', text: s.slice(0, 6000), at });
      else if (tools.length) { const l = out.at(-1); if (l?.who === 'tools') l.names.push(...tools); else out.push({ who: 'tools', names: tools, at }); }
    }
  }
  return out.slice(-120);
}

const body = req => new Promise(r => { let s = ''; req.on('data', d => { s += d; if (s.length > 1e5) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch { r({}); } }); });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, ORIGIN);
  if (req.headers.host !== HOST) { res.writeHead(404); return res.end(); }
  const send = (code, type, b) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(b); };
  const json = (o, code = 200) => send(code, 'application/json; charset=utf-8', JSON.stringify(o));
  const file = (p, type) => send(200, type, readFileSync(join(HERE, p)));
  const P = url.pathname;
  // api.mjs: 바뀌면 다음 요청부터 새로 읽는다 (서버·터미널을 다시 시작하지 않고 기능을 고치려고)
  try {
    const v = statSync(join(HERE, 'api.mjs')).mtimeMs;
    const mod = await import('./api.mjs?v=' + v);
    if (await mod.handle(req, res, url, CTX)) return;
  } catch (e) { if (e.code !== 'ENOENT') { console.error('api.mjs', e); } }
  if (P === '/') return file('index.html', 'text/html; charset=utf-8');
  if (P === '/xterm.js') return file('node_modules/@xterm/xterm/lib/xterm.js', 'text/javascript');
  if (P === '/xterm.css') return file('node_modules/@xterm/xterm/css/xterm.css', 'text/css');
  if (P === '/fit.js') return file('node_modules/@xterm/addon-fit/lib/addon-fit.js', 'text/javascript');
  if (P === '/api/state') { claim(); } if (P === '/api/state') return json({ groups: G.groups, sessions: sessions().map(({ p, ...s }) => ({ ...s, g: groupOf({ ...s }) })) });
  if (P === '/api/log') {
    const id = url.searchParams.get('id'); const s = UUID.test(id || '') && sessions().find(x => x.id === id);
    return s ? json(logOf(s.p)) : json({ error: 'not found' }, 404);
  }
  if (P === '/api/terms') return json(termList());
  if (P === '/api/agents') {
    const id = url.searchParams.get('id'); const s = UUID.test(id || '') && sessions().find(x => x.id === id);
    return s ? json(agentsOf(s.p)) : json({ error: 'not found' }, 404);
  }
  if (req.method !== 'POST') { res.writeHead(404); return res.end(); }
  // 여기부터 바꾸는 요청: 같은 출처만
  if (req.headers.origin !== ORIGIN) { res.writeHead(403); return res.end(); }
  const b = await body(req);
  if (P === '/api/term') {
    if (b.sid) {
      const s = UUID.test(b.sid) && sessions().find(x => x.id === b.sid);
      if (!s) return json({ error: 'not found' }, 404);
      const have = termOf(s.id); if (have) return json({ key: have.key });
      // 다른 창에서 이미 돌고 있으면 두 번 이어 열지 않는다 (같은 기록 파일을 둘이 쓰게 됨)
      if (s.live) return json({ error: 'live' }, 409);
      // cmd만 먼저 띄우고, 이어 열 명령은 입력줄에 적어만 둔다 (Enter는 사용자가)
      return json({ key: spawnTerm({ sid: s.id, cwd: s.cwd, args: [], label: s.name || s.first || s.id.slice(0, 8), type: 'claude --resume ' + s.id }).key });
    }
    const g = G.groups.find(x => x.id === b.gid), cwd = g?.dirs?.[0] || homedir();
    const claude = !!b.claude;
    return json({ key: spawnTerm({ sid: null, cwd, args: claude ? ['/k', 'claude'] : [], label: (claude ? '새 claude · ' : 'cmd · ') + (g?.name || '홈'), claude }).key });
  }
  if (P === '/api/kill') {
    const t = TERMS.get(b.key); if (t) { try { t.pty.kill(); } catch {} TERMS.delete(t.key); for (const ws of t.clients) ws.close(); }
    return json({ ok: true });
  }
  if (P === '/api/groups') {
    const g = G.groups.find(x => x.id === b.gid);
    const name = String(b.name || '').trim().slice(0, 40);
    if (b.op === 'add' && name) G.groups.push({ id: 'g-' + Date.now().toString(36), name, dirs: [] });
    else if (b.op === 'rename' && g && name) g.name = name;
    else if (b.op === 'del' && g) { G.groups = G.groups.filter(x => x !== g); for (const k in G.assign) if (G.assign[k] === g.id) delete G.assign[k]; }
    else if (b.op === 'fold' && g) g.fold = !!b.fold;
    else if (b.op === 'up' || b.op === 'down') { const i = G.groups.indexOf(g), j = i + (b.op === 'up' ? -1 : 1); if (g && j >= 0 && j < G.groups.length) [G.groups[i], G.groups[j]] = [G.groups[j], G.groups[i]]; }
    else if (b.op === 'move' && UUID.test(b.id || '')) { if (b.gid === null) G.assign[b.id] = '-'; else if (g) G.assign[b.id] = g.id; }
    else return json({ error: 'bad' }, 400);
    saveG(); return json({ ok: true });
  }
  if (P === '/api/rename' || P === '/api/delete') {
    const s = UUID.test(b.id || '') && sessions().find(x => x.id === b.id);
    if (!s) return json({ error: 'not found' }, 404);
    if (s.live) return json({ error: 'live' }, 409);
    if (P === '/api/rename') {
      const name = String(b.name || '').trim().slice(0, 80); if (!name) return json({ error: 'bad' }, 400);
      appendFileSync(s.p, JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: s.id }) + '\n');
    } else {
      // 지우지 않고 휴지통으로: trash/<프로젝트폴더>/<id>.jsonl (+ 같은 이름 폴더)
      const dest = join(TRASH, s.p.split(/[\\/]/).at(-2)); mkdirSync(dest, { recursive: true });
      renameSync(s.p, join(dest, s.id + '.jsonl'));
      const dir = s.p.slice(0, -6); if (existsSync(dir)) renameSync(dir, join(dest, s.id));
      delete G.assign[s.id]; saveG();
    }
    return json({ ok: true });
  }
  res.writeHead(404); res.end();
});

// 터미널: 서버가 계속 들고 있다. 페이지를 닫거나 새로고침해도 안 끊기고, 다시 붙으면 화면을 되돌려 준다.
const TERMS = new Map();  // key → { key, sid, label, cwd, at, pty, buf, clients:Set }
let NK = 0;
const BUF_MAX = 400 * 1024;
function termOf(sid) {
  for (const t of TERMS.values()) if (t.sid === sid) return t;
  return null;
}
// "새 claude"로 연 터미널은 처음엔 세션 id를 모른다: 같은 폴더에서 그 뒤에 시작한 창이 등록되면 그걸로 잡는다
function claim() {
  const pending = [...TERMS.values()].filter(t => !t.sid && t.claude);
  if (!pending.length) return;
  const taken = new Set([...TERMS.values()].map(t => t.sid).filter(Boolean));
  for (const [sid, r] of live()) {
    if (taken.has(sid)) continue;
    const t = pending.find(t => !t.sid && norm(t.cwd) === norm(r.cwd) && r.startedAt >= t.at - 2000);
    if (t) { t.sid = sid; taken.add(sid); }
  }
}
function spawnTerm({ sid, cwd, args, label, claude, type }) {
  if (!existsSync(cwd)) cwd = homedir();
  const p = pty.spawn('cmd.exe', args, { name: 'xterm-256color', cols: 120, rows: 30, cwd, env: ENV, useConpty: true });
  const t = { key: 'k' + (++NK), sid, label, cwd, at: Date.now(), claude: !!claude, pty: p, buf: '', clients: new Set() };
  p.onData(d => { if (type && /[A-Za-z]:\\[^\r\n]*>/.test(t.buf + d)) { const w = type; type = null; setTimeout(() => { try { p.write(w); } catch {} }, 150); } t.buf += d; if (t.buf.length > BUF_MAX) t.buf = t.buf.slice(-BUF_MAX); for (const ws of t.clients) ws.readyState === 1 && ws.send(d); });
  p.onExit(() => { TERMS.delete(t.key); for (const ws of t.clients) ws.close(); });
  TERMS.set(t.key, t);
  return t;
}
const termList = () => (claim(), [...TERMS.values()].map(t => ({ key: t.key, sid: t.sid, label: t.label, cwd: t.cwd })));

// 서브에이전트 구성: <로그 폴더>/<세션>/subagents/agent-*.jsonl + .meta.json
const AMETA = new Map();
function agentsOf(p) {
  const dir = join(p.slice(0, -6), 'subagents'); let fs;
  try { fs = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const f of fs) if (f.endsWith('.jsonl')) {
    const fp = join(dir, f), id = f.slice(6, -6); let m; try { m = statSync(fp).mtimeMs; } catch { continue; }
    let x = AMETA.get(fp);
    if (!x || x.m !== m) {
      let meta = {}; try { meta = JSON.parse(readFileSync(fp.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch {}
      const all = readFileSync(fp, 'utf8'), tools = {};
      for (const mt of all.matchAll(/"type":"tool_use","id":"[^"]*","name":"([^"]+)"/g)) tools[mt[1]] = (tools[mt[1]] || 0) + 1;
      const first = all.match(/"timestamp":"([^"]+)"/);
      x = { m, id, type: meta.agentType || 'agent', desc: meta.description || '', model: meta.model || meta.pickedEffortModel || '',
        depth: meta.spawnDepth || 1, bg: meta.requestShape === 'background', finished: !!meta.finished,
        tools: Object.entries(tools).sort((a, b) => b[1] - a[1]), start: first ? Date.parse(first[1]) : m };
      AMETA.set(fp, x);
    }
    out.push({ ...x, running: !x.finished && Date.now() - m < 120e3 });
  }
  return out.sort((a, b) => a.start - b.start);
}

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, h) => {
  if (req.headers.origin !== ORIGIN || req.headers.host !== HOST) { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, h, ws => attach(ws, new URL(req.url, ORIGIN)));
});
function attach(ws, url) {
  const key = url.searchParams.get('key');
  const t = TERMS.get(key);
  if (!t) { ws.send('\x1b[90m[이미 끝난 터미널입니다]\x1b[0m\r\n'); return ws.close(); }
  t.clients.add(ws);
  if (t.buf) ws.send(t.buf);
  ws.on('message', m => {
    const s = m.toString();
    if (s.startsWith('\x00r')) { const [c, r] = s.slice(2).split(','); try { t.pty.resize(Math.max(20, +c || 80), Math.max(5, +r || 24)); } catch {} }
    else t.pty.write(s);
  });
  ws.on('close', () => t.clients.delete(ws));  // 페이지가 떠나도 터미널은 계속 돈다
}

server.listen(PORT, '127.0.0.1', () => console.log('workbench ' + ORIGIN));
