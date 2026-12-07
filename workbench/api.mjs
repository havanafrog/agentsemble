// 작업대 추가 API. server.mjs가 요청마다 파일 시각을 보고 바뀌었으면 새로 읽는다 → 고쳐도 서버·터미널 재시작 없음.
// 처리했으면 true, 아니면 false(→ server.mjs의 기존 처리로).
import { readFileSync, readdirSync, statSync, openSync, readSync, closeSync, existsSync } from 'node:fs';
import { join, dirname, resolve, parse } from 'node:path';
import { execFile } from 'node:child_process';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHUNK = 2 * 1024 * 1024;

function send(res, o, code = 200) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(o)); return true;
}
const body = req => new Promise(r => { let s = ''; req.on('data', d => { s += d; if (s.length > 1e5) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch { r({}); } }); });

// ── 대화: 끝에서부터 2MB씩 거슬러 읽기 ──────────────
function readRange(p, from, to) {
  const fd = openSync(p, 'r'), b = Buffer.alloc(to - from);
  readSync(fd, b, 0, b.length, from); closeSync(fd); return b.toString('utf8');
}
function parseLog(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.isMeta || j.isSidechain) continue;
    const c = j.message?.content, at = j.timestamp;
    if (j.type === 'user') {
      const s = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : '';
      if (s && !/^<(command-|local-command|system-reminder|task-notification)/.test(s.trim())) out.push({ who: 'me', text: s.slice(0, 4000), at });
    } else if (j.type === 'assistant' && Array.isArray(c)) {
      const s = c.filter(x => x.type === 'text').map(x => x.text).join('\n').trim();
      const tools = c.filter(x => x.type === 'tool_use').map(x => x.name);
      if (s) out.push({ who: 'claude', text: s.slice(0, 6000), at });
      else if (tools.length) { const l = out.at(-1); if (l?.who === 'tools') l.names.push(...tools); else out.push({ who: 'tools', names: tools, at }); }
    }
  }
  return out;
}
// before = 이 바이트 앞까지 읽는다(없으면 파일 끝). 줄 중간에서 자르지 않게 첫 줄바꿈 뒤부터.
function logPage(p, before) {
  const size = statSync(p).size, end = Math.min(before ?? size, size);
  let start = Math.max(0, end - CHUNK);
  let text = readRange(p, start, end);
  if (start > 0) { const nl = text.indexOf('\n'); start += Buffer.byteLength(text.slice(0, nl + 1)); text = text.slice(nl + 1); }
  return { items: parseLog(text), start };
}

// ── 폴더 고르기 ─────────────────────────────────
function gitDirOf(dir) {
  const g = join(dir, '.git');
  try {
    const st = statSync(g);
    if (st.isDirectory()) return g;
    const m = readFileSync(g, 'utf8').match(/^gitdir:\s*(.+)$/m);  // worktree
    if (m) return resolve(dir, m[1].trim());
  } catch {}
  return null;
}
function branchOf(dir) {
  const g = gitDirOf(dir); if (!g) return null;
  try { const h = readFileSync(join(g, 'HEAD'), 'utf8').trim(); return h.startsWith('ref:') ? h.replace(/^ref:\s*refs\/heads\//, '') : h.slice(0, 7); } catch { return '?'; }
}
const SKIP = /^(node_modules|\.git|\.venv|venv|__pycache__|dist|build|\.next|AppData|\$Recycle\.Bin)$/i;
function listDirs(path) {
  const out = [];
  let names = []; try { names = readdirSync(path, { withFileTypes: true }); } catch { return null; }
  for (const d of names) {
    if (!d.isDirectory() || d.name.startsWith('.') || SKIP.test(d.name)) continue;
    const p = join(path, d.name), b = branchOf(p);
    out.push({ name: d.name, path: p, git: b !== null, branch: b });
  }
  return out.sort((a, b) => (b.git - a.git) || a.name.localeCompare(b.name, 'ko'));
}
// 바탕화면 아래 git 저장소 찾기 (readdir만, 3단계, 1분 캐시)
let REPOS = { at: 0, list: [] };
function findRepos(home) {
  if (Date.now() - REPOS.at < 60e3) return REPOS.list;
  const list = [], root = join(home, 'Desktop');
  const walk = (p, depth) => {
    if (list.length > 200) return;
    let names; try { names = readdirSync(p, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      if (!d.isDirectory() || d.name.startsWith('.') || SKIP.test(d.name)) continue;
      const q = join(p, d.name), b = branchOf(q);
      if (b !== null) list.push({ name: d.name, path: q, branch: b });
      else if (depth < 4) walk(q, depth + 1);
    }
  };
  walk(root, 1);
  REPOS = { at: Date.now(), list };
  return list;
}

// ── git 상태 (누를 때만 실행: 이 PC는 프로그램 하나 띄우는 데 수 초 걸린다) ──
const git = (cwd, args) => new Promise(r => execFile('git', ['-c', 'core.quotePath=false', ...args], { cwd, timeout: 60e3, windowsHide: true, maxBuffer: 4e6 }, (e, out, err) => r(e ? { error: (err || e.message).trim() } : { out })));

export async function handle(req, res, url, C) {
  const P = url.pathname;
  if (P === '/api/log2') {
    const id = url.searchParams.get('id'); const s = UUID.test(id || '') && C.sessions().find(x => x.id === id);
    if (!s) return send(res, { error: 'not found' }, 404);
    const b = url.searchParams.get('before');
    return send(res, logPage(s.p, b == null ? null : +b));
  }
  if (P === '/api/dirs') {
    const home = C.homedir();
    const path = resolve(url.searchParams.get('path') || join(home, 'Desktop'));
    const dirs = listDirs(path); if (!dirs) return send(res, { error: '열 수 없는 폴더' }, 400);
    const up = dirname(path);
    return send(res, { path, parent: up !== path ? up : null, root: parse(path).root, git: branchOf(path) !== null, branch: branchOf(path), dirs });
  }
  if (P === '/api/repos') return send(res, findRepos(C.homedir()));
  if (P === '/api/files') {  // 폴더 안의 파일·폴더 (세션 id를 주면 그 세션 폴더)
    const id = url.searchParams.get('id');
    const s = id && UUID.test(id) && C.sessions().find(x => x.id === id);
    const path = resolve(url.searchParams.get('path') || s?.cwd || C.homedir());
    let names; try { names = readdirSync(path, { withFileTypes: true }); } catch { return send(res, { error: '열 수 없는 폴더' }, 400); }
    const items = [];
    for (const d of names) {
      if (items.length >= 2000) break;
      let st; try { st = statSync(join(path, d.name)); } catch { continue; }
      items.push({ name: d.name, dir: st.isDirectory(), size: st.size, m: st.mtimeMs });
    }
    items.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, 'ko'));
    const up = dirname(path);
    return send(res, { path, parent: up !== path ? up : null, git: branchOf(path), items });
  }
  if (P === '/api/file') {  // 글 파일 미리보기: 앞 200KB, 바이너리는 내용 없이
    const path = resolve(url.searchParams.get('path') || '');
    let st; try { st = statSync(path); } catch { return send(res, { error: '없는 파일' }, 404); }
    if (!st.isFile()) return send(res, { error: '파일이 아닙니다' }, 400);
    const n = Math.min(st.size, 200 * 1024), fd = openSync(path, 'r'), b = Buffer.alloc(n);
    readSync(fd, b, 0, n, 0); closeSync(fd);
    const bin = b.subarray(0, 8192).includes(0);
    return send(res, { path, size: st.size, m: st.mtimeMs, binary: bin, cut: st.size > n, text: bin ? '' : b.toString('utf8') });
  }
  if (P === '/api/gitinfo') {  // 과제별 브랜치: .git/HEAD 파일만 읽는다
    const o = {}; for (const g of C.groups().groups) { const d = g.dirs?.[0]; if (d) o[g.id] = { dir: d, branch: branchOf(d) }; }
    return send(res, o);
  }
  if (P === '/api/git') {
    const g = C.groups().groups.find(x => x.id === url.searchParams.get('gid'));
    const d = g?.dirs?.[0]; if (!d || !gitDirOf(d)) return send(res, { error: 'git 폴더가 아닙니다' }, 400);
    const [st, lg] = await Promise.all([git(d, ['status', '--porcelain=v1', '-b']), git(d, ['log', '--oneline', '-n', '12', '--date=short', '--format=%h %ad %s'])]);
    return send(res, { dir: d, status: st, log: lg });
  }
  if (P === '/api/gdir' && req.method === 'POST') {
    if (req.headers.origin !== C.ORIGIN) return send(res, { error: 'origin' }, 403);
    const b = await body(req), G = C.groups();
    const dir = b.dir ? resolve(String(b.dir)) : null;
    if (dir && !existsSync(dir)) return send(res, { error: '없는 폴더' }, 400);
    if (b.op === 'add') {
      const name = String(b.name || '').trim().slice(0, 40); if (!name) return send(res, { error: 'bad' }, 400);
      G.groups.push({ id: 'g-' + Date.now().toString(36), name, dirs: dir ? [dir] : [] });
    } else {
      const g = G.groups.find(x => x.id === b.gid); if (!g) return send(res, { error: 'not found' }, 404);
      g.dirs = dir ? [dir] : [];
    }
    C.saveG(); return send(res, { ok: true });
  }
  return false;
}
