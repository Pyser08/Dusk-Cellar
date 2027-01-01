#!/usr/bin/env node
// Dusk Cellar 실행기 — 리스 서버와 Dusk Cellar를 한 명령으로 함께 켠다.
//
// 쓰는 법 (리스 폴더에 이 파일을 두고):
//   node cellar-start.cjs                       리스(server/node/server.cjs)와 Dusk Cellar를 함께 켬
//   node cellar-start.cjs --risu 경로/server.cjs   리스 시작 파일이 다른 곳에 있을 때
//   node cellar-start.cjs --dusk-port 6011      Dusk Cellar 포트(기본 6011)
//   node cellar-start.cjs --no-dusk             Dusk 없이 리스만
//   pm2 start cellar-start.cjs --name risu      pm2로 쓸 때(리스 대신 이 파일을 등록)
//   -- 뒤의 인자는 리스에 그대로 넘긴다:  node cellar-start.cjs -- --port 6001
//
// 동작:
//   · 리스를 먼저 켜고, Dusk Cellar를 따로(자식 프로세스) 켠다 — 서로 오류가 번지지 않는다.
//   · 리스가 꺼지면 Dusk도 끄고 같은 종료 코드로 끝낸다(pm2가 리스 재시작을 그대로 맡는다).
//   · Dusk가 죽으면 Dusk만 다시 켠다(최대 5번, 점점 늦게). 리스는 건드리지 않는다.
//   · Ctrl+C·종료 신호는 둘 다에게 전한다.
//   · Node 기본 기능만 쓴다(npm install 불필요). 리스 파일은 읽지도 고치지도 않는다.
//   · Dusk 데이터는 이 파일 옆 dusk-data/ 에만 쓴다.
//   · 기억 저장소 코드는 같은 폴더의 store.cjs, 백업은 backup.cjs(함께 있어야 한다).
//   · 백업 대상: 리스 세이브 폴더(기본 <리스>/save, --save-dir) + dusk-data/mem. 보관 개수 --keep(기본 5).
//   · 세이브 폴더 기본값: RISUBARD_DATA_ROOT 환경변수가 있으면 그 폴더, 없으면 <리스>/save.
//   · 플러그인 수정(plugins.cjs, 지금은 RisuBard만): 리스 서버 주소는 127.0.0.1:--risu-port(기본 PORT 환경변수, 없으면 7777).
"use strict";
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");

// node -e / -p 로 불러오면(require("…/cellar-start.cjs")) 실행기가 통째로 켜져서 프로세스가 끝없이 불어난다 → 거부한다.
// (require.main으로 구분하면 pm2처럼 ESM 방식으로 불러오는 실행 환경에서 정상 실행까지 막혀서 execArgv로만 본다)
if (process.execArgv.some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print" || /^--(eval|print)=/.test(a))) throw new Error("cellar-start.cjs는 node -e 로 불러올 수 없어요(직접 실행하는 파일이에요)");

const VERSION = "0.1.5";
// 분석 엔진 버전: 엔진 파일 첫 줄 배너(// Dusk Atelier vX.Y.Z 분석 엔진)를 시작할 때 한 번 읽는다(엔진을 불러오지는 않음). /cellar/health의 engine 값.
const ENGINE_VERSION = (() => { try { const head = require("node:fs").readFileSync(require("node:path").join(__dirname, "engine", "atelier-engine.mjs"), "utf8").slice(0, 300); return /Dusk Atelier v(\d+\.\d+\.\d+)/.exec(head)?.[1] ?? ""; } catch { return ""; } })();
const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const own = dash < 0 ? argv : argv.slice(0, dash);
const pass = dash < 0 ? [] : argv.slice(dash + 1);
const opt = (name, def) => { const i = own.indexOf(name); return i >= 0 && own[i + 1] && !own[i + 1].startsWith("--") ? own[i + 1] : def; };
const flag = (name) => own.includes(name);
const log = (...a) => console.log("[cellar]", ...a);

// ── Dusk Cellar (자식 프로세스로 실행됨) ──
if (flag("--role-server")) {
  // 실행기가 사라지면(pm2가 실행기만 강제 종료 등) 고아로 남아 포트를 붙잡고 있지 않게 스스로 끝낸다
  process.on("disconnect", () => process.exit(0));
  // 부모가 사라져 stdout/stderr 파이프가 닫히면 로그 한 줄에 EPIPE로 죽지 않게 한다(요청 처리 중에 죽으면 응답 없이 연결이 끊긴다)
  for (const st of [process.stdout, process.stderr]) st.on("error", () => {});
  const port = Number(opt("--dusk-port", 6011));
  const host = opt("--dusk-host", "127.0.0.1");
  const dataDir = path.resolve(opt("--data-dir", path.join(__dirname, "dusk-data")));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dataId = crypto.createHash("sha256").update(dataDir).digest("hex").slice(0, 12);   // 같은 설치(데이터 폴더)인지 구분
  const tokenFile = path.join(dataDir, "token.txt");
  let token;
  try { token = fs.readFileSync(tokenFile, "utf8").trim(); } catch { /* 처음 */ }
  if (!token) {
    token = crypto.randomBytes(24).toString("base64url");
    fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
    log(`접속 토큰을 만들었어요: ${tokenFile}`);
  }
  const started = Date.now();
  const send = (res, code, body) => {
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      // 플러그인은 리스 페이지(다른 포트) 안에서 부르므로 열어 둔다. 실제 보호는 토큰이 맡는다.
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      "access-control-allow-private-network": "true",
    });
    res.end(JSON.stringify(body));
  };
  // 같은 기기(127.0.0.1)에서 온 요청은 토큰 없이 받는다: 플러그인은 리스 서버의 프록시(/proxy2)를 거쳐 오는데,
  // 그 프록시는 리스 암호로 이미 막혀 있다. 다른 주소에서 온 요청(--dusk-host로 밖에 연 경우)은 토큰이 있어야 한다.
  const REQUIRE_TOKEN = flag("--require-token");
  const loopback = (req) => /^(127\.|::1$|::ffff:127\.)/.test(String(req.socket.remoteAddress ?? ""));
  const authed = (req) => {
    if (!REQUIRE_TOKEN && loopback(req)) return true;
    const h = String(req.headers.authorization ?? "");
    const got = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
    const want = Buffer.from(token);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  };
  const { createStore, MAX_VALUE } = require("./store.cjs");
  const mem = createStore({ dir: dataDir, log });
  // 백업(backup.cjs): 리스 세이브 폴더 + Cellar 기억. 복원은 리스를 멈춰야 하므로 실행기(부모)에게 맡긴다.
  const saveDir = opt("--save-dir", "");
  const { createBackups } = require("./backup.cjs");
  const backups = saveDir ? createBackups({ dataDir, saveDir, keep: Number(opt("--keep", 5)) || 5, log }) : null;
  // 플러그인 수정(plugins.cjs): 지금은 RisuBard만. 리스 서버 주소는 같은 기기의 --risu-port(기본: 리스와 같은 PORT 환경변수, 없으면 7777)
  const { createPlugins, detectHost } = require("./plugins.cjs");
  const altUrls = () => [...new Set([process.env.PORT, "7777", "6001"].filter(Boolean))].map((p) => `http://127.0.0.1:${p}`);
  const plugins = saveDir ? createPlugins({ dataDir, saveDir, hostDir: opt("--host-dir", ""), risuUrl: `http://127.0.0.1:${opt("--risu-port", "7777")}`, altUrls: altUrls(), log }) : null;
  const { createAssets } = require("./assets.cjs");
  const assets = saveDir ? createAssets({ saveDir, host: detectHost(saveDir), risuUrl: `http://127.0.0.1:${opt("--risu-port", "7777")}`, altUrls: altUrls(), log }) : null;
  const { createAnalysis } = require("./analysis.cjs");
  const analysis = createAnalysis({ mem, log, backupDir: path.join(dataDir, "analysis-backups") });
  const { createUpdate } = require("./update.cjs");
  const updater = createUpdate({ root: __dirname, dataDir, log });
  const features = () => ["mem", "update", ...(backups ? ["backup"] : []), ...(assets?.status().ok ? ["assets"] : []), ...(plugins && detectHost(saveDir) !== "unknown" ? ["plugins"] : []), ...(analysis.available() ? ["analysis", "analysis-relay"] : [])];
  // 요청 본문(JSON)을 읽는다. 한도를 넘으면 413.
  const readJson = (req, max = MAX_VALUE) => new Promise((resolve, reject) => {
    const limit = max + 64 * 1024;
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error("요청이 너무 커요"), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { const v = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; if (v === null || typeof v !== "object" || Array.isArray(v)) throw 0; resolve(v); } catch { reject(Object.assign(new Error("JSON 객체가 아니에요"), { status: 400 })); } });
    req.on("error", reject);
  });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (req.method === "OPTIONS") return send(res, 204, {});
      // 연결 확인은 토큰 없이도 된다(있는지만 알려 줌, 데이터 없음). features: 이 서버가 지원하는 기능
      if (url.pathname === "/cellar/health") return send(res, 200, { ok: true, name: "dusk-cellar", version: VERSION, engine: ENGINE_VERSION, uptime: Math.round((Date.now() - started) / 1000), auth: authed(req), features: features(), pid: process.pid, dataId });
      if (!authed(req)) return send(res, 401, { ok: false, error: "토큰이 없거나 달라요" });

      // 기억 저장소(store.cjs). 쓰기는 모두 POST /cellar/mem/batch로도 보낼 수 있다(프록시가 PUT·DELETE를 막을 때 대비)
      if (url.pathname === "/cellar/mem" && req.method === "GET") return send(res, 200, { ok: true, items: mem.list(url.searchParams.get("prefix") ?? "") });
      if (url.pathname === "/cellar/mem/batch" && req.method === "POST") return send(res, 200, { ok: true, results: mem.batch((await readJson(req)).ops) });
      if (url.pathname.startsWith("/cellar/mem/")) {
        let key; try { key = decodeURIComponent(url.pathname.slice("/cellar/mem/".length)); } catch { return send(res, 400, { ok: false, error: "키 주소 인코딩이 올바르지 않아요" }); }
        if (req.method === "GET") {
          const got = mem.get(key);
          if (!got) return send(res, 404, { ok: false, error: "없는 키예요" });
          // ifRev: 플러그인이 이미 가진 rev와 같으면 값을 빼고 보낸다(큰 기억 폴더를 매번 다시 받지 않게)
          if (url.searchParams.get("ifRev") === String(got.rev)) return send(res, 200, { ok: true, key, rev: got.rev, updatedAt: got.updatedAt, same: true });
          // pack=1: 큰 값은 gzip+base64로 담아 보낸다(기억 6MB → 약 1.5MB). HTTP 압축(content-encoding)은 쓰지 않는다:
          // 플러그인 요청은 리스 서버 프록시(/proxy2)를 거치는데, 프록시가 압축을 풀어 다시 보내서 폰까지는 줄지 않고, 리스 본가는 content-length를 그대로 넘겨 답이 잘릴 수 있다(신고 #336).
          if (url.searchParams.get("pack") === "1" && typeof got.value === "string" && got.value.length > 65536) {
            const { value, ...rest } = got, gz = await new Promise((ok, no) => require("node:zlib").gzip(Buffer.from(value, "utf8"), { level: 5 }, (e, b) => (e ? no(e) : ok(b))));
            return send(res, 200, { ok: true, ...rest, gz: gz.toString("base64"), len: value.length });
          }
          return send(res, 200, { ok: true, ...got });
        }
        if (req.method === "PUT") { const b = await readJson(req); return send(res, 200, mem.put(key, b.value, b)); }
        if (req.method === "DELETE") return send(res, 200, mem.del(key, { baseRev: url.searchParams.get("baseRev") ?? undefined }));
      }
      if (url.pathname === "/cellar/backup") {
        if (!backups) return send(res, 404, { ok: false, error: "세이브 폴더를 몰라서 백업을 쓸 수 없어요(--save-dir)" });
        if (req.method === "GET") return send(res, 200, { ok: true, items: backups.list(), job: backups.status(), restore: (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, "restore-status.json"), "utf8")); } catch { return null; } })() });
        if (req.method === "POST") {
          const b = await readJson(req);
          if (b.action === "create") return send(res, 200, { ok: true, job: backups.startCreate({ label: String(b.label ?? "").slice(0, 40) }) });
          if (b.action === "delete") return send(res, 200, await backups.remove(b.id));
          if (b.action === "restore") {
            if (typeof process.send !== "function") return send(res, 409, { ok: false, error: "실행기 없이 켜져 있어서 복원할 수 없어요" });
            if (!backups.has(String(b.id))) return send(res, 404, { ok: false, error: "없는 백업이에요" });
            const j = backups.status();
            if (j && !j.finishedAt) return send(res, 409, { ok: false, error: "백업이 끝난 뒤에 복원해 주세요" });
            try { fs.writeFileSync(path.join(dataDir, "restore-status.json"), JSON.stringify({ id: String(b.id), phase: "queued", at: Date.now(), updatedAt: Date.now() })); } catch { /* 무시 */ }
            send(res, 200, { ok: true, restarting: true });
            // 응답이 나간 뒤에 실행기에게 부탁한다(리스·Cellar를 멈추고 복원한 뒤 다시 켬)
            setTimeout(() => process.send({ type: "restore", id: String(b.id) }), 300);
            return;
          }
          return send(res, 400, { ok: false, error: "action은 create·restore·delete예요" });
        }
      }
      // 플러그인 수정. 쓰기는 POST만(리스 프록시가 GET·POST만 확실히 넘긴다). action: list · get · apply
      if (url.pathname === "/cellar/plugins" && req.method === "POST") {
        if (!plugins) return send(res, 404, { ok: false, error: "세이브 폴더를 몰라서 플러그인을 고칠 수 없어요(--save-dir)" });
        const b = await readJson(req);
        if (b.action === "list") return send(res, 200, await plugins.list());
        if (b.action === "get") return send(res, 200, await plugins.get(b));
        if (b.action === "apply") return send(res, 200, await plugins.apply(b));
        if (b.action === "mutate") return send(res, 200, await plugins.mutate(b));
        if (b.action === "export") return send(res, 200, await plugins.exportAll(b));
        return send(res, 400, { ok: false, error: "action은 list·get·apply·mutate·export예요" });
      }
      // 자체 업데이트(update.cjs, git clone 설치). action: check · apply · rollback. apply·rollback은 응답 뒤 Cellar만 다시 켠다
      if (url.pathname === "/cellar/update" && req.method === "POST") {
        const b = await readJson(req);
        if (b.action === "check") return send(res, 200, await updater.check());
        if (b.action === "apply" || b.action === "rollback") {
          if (typeof process.send !== "function") return send(res, 409, { ok: false, error: "실행기 없이 켜져 있어서 다시 켤 수 없어요" });
          const r = b.action === "apply" ? await updater.apply() : await updater.rollback();
          const restarting = r.updated !== false;
          // 응답이 완전히 나간 뒤(연결이 닫힌 뒤)에 재시작한다. 곧바로 끊으면 프록시를 거치는 플러그인이 응답을 못 받는다
          if (restarting) { let sent = false; const go = () => { if (sent) return; sent = true; setTimeout(() => process.send({ type: "restart" }), 1500); }; res.once("close", go); setTimeout(go, 5000); }
          send(res, 200, { ...r, restarting });
          return;
        }
        return send(res, 400, { ok: false, error: "action은 check·apply·rollback이에요" });
      }
      // 에셋 빠른 쓰기(assets.cjs). action: status · missing · put (본문 한도 64MB)
      if (url.pathname === "/cellar/assets" && req.method === "POST") {
        if (!assets) return send(res, 404, { ok: false, error: "세이브 폴더를 몰라서 에셋을 쓸 수 없어요(--save-dir)" });
        const b = await readJson(req, 64 * 1024 * 1024);
        if (b.action === "status") return send(res, 200, { ok: true, ...assets.status() });
        if (b.action === "missing") return send(res, 200, { ok: true, ...(await assets.missing(b)) });
        if (b.action === "put") return send(res, 200, { ok: true, ...(await assets.put(b)) });
        return send(res, 400, { ok: false, error: "action은 status·missing·put이에요" });
      }
      if (url.pathname === "/cellar/analysis" && req.method === "POST") {
        const b = await readJson(req, 48 * 1024 * 1024);
        if (b.action === "status") return send(res, 200, { ok: true, ...analysis.status({ claim: b.claim === true }) });
        if (b.action === "result") return send(res, 200, analysis.relayResult(b));
        if (b.action === "start") return send(res, 200, { ok: true, job: await analysis.start(b) });
        if (b.action === "cancel") return send(res, 200, analysis.cancel());
        return send(res, 400, { ok: false, error: "action은 status·start·cancel이에요" });
      }
      return send(res, 404, { ok: false, error: "없는 주소예요" });
    } catch (e) {
      // 충돌(409)이면 서버의 현재 rev를 알려 준다. 플러그인은 GET으로 값을 받아 합친 뒤 그 rev로 다시 쓴다
      // e.extra: 플러그인 수정이 알려 주는 상세(현재 해시·스냅샷 이름·쓰였는지 등)
      const extra = { ...(e.conflict ? { conflict: true, rev: e.rev } : {}), ...(e.extra ?? {}) };
      send(res, e.status ?? 500, { ok: false, error: String(e?.message ?? e), ...extra });
    }
  });
  let tookOver = false;
  server.on("error", async (e) => {
    if (e.code === "EADDRINUSE" && !tookOver) {
      tookOver = true;
      // 같은 설치(데이터 폴더)의 이전 Dusk Cellar가 고아로 남아 포트를 잡고 있으면 끄고 이어받는다(pm2가 실행기만 죽였을 때 등)
      try {
        const j = await (await fetch(`http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/cellar/health`, { signal: AbortSignal.timeout(2000) })).json();
        if (j?.name === "dusk-cellar" && j.dataId === dataId && Number.isInteger(j.pid) && j.pid !== process.pid) {
          log(`같은 데이터 폴더를 쓰는 이전 Dusk Cellar(pid ${j.pid})가 남아 있어서 끄고 이어받아요`);
          process.kill(j.pid, "SIGTERM");
          for (let i = 0; i < 25; i++) { await new Promise((r) => setTimeout(r, 200)); try { process.kill(j.pid, 0); } catch { break; } }
          return server.listen(port, host, onUp);
        }
      } catch { /* 아래에서 안내 */ }
    }
    if (e.code === "EADDRINUSE") { log(`포트 ${port}를 이미 쓰고 있어요. 이전 Dusk Cellar가 남아 있을 수 있어요(ss -ltnp | grep ${port} 로 찾아 kill). 아니면 --dusk-port로 다른 번호를 주세요.`); process.exit(78); }
    log("서버 오류:", e.message); process.exit(1);
  });
  const onUp = () => log(`Dusk Cellar v${VERSION} — http://${host}:${port}/cellar/health`);
  server.listen(port, host, onUp);
  let stopping = false;
  const stop = () => {
    if (stopping) return; stopping = true;
    setTimeout(() => process.exit(0), 3000).unref();   // 붙잡힌 연결이 있어도 3초 안에 끝낸다
    server.close(() => process.exit(0)); server.closeAllConnections?.();
  };
  // 예상 못 한 오류 하나로 서버가 통째로 죽지 않게 한다. 짧은 시간에 계속 나면 그때는 끝내서 실행기가 새로 켜게 한다
  const errs = [];
  const survive = (kind) => (e) => {
    log(`${kind}:`, e?.stack ?? e);
    const now = Date.now(); errs.push(now); while (errs.length && now - errs[0] > 60_000) errs.shift();
    if (errs.length > 20) { log("오류가 계속 나서 스스로 끝내요(실행기가 다시 켭니다)"); process.exit(1); }
  };
  process.on("uncaughtException", survive("처리 못 한 오류"));
  process.on("unhandledRejection", survive("처리 못 한 약속 실패"));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // 부모(실행기)가 사라지면 같이 끝난다
  process.on("disconnect", stop);
  return;
}

// ── 실행기 ──
// 리스를 띄울 때 Node 옵션을 그대로 넘기되, 코드를 직접 실행하는 옵션(-e·-p 등)은 빼서 실행기가 자기 자신을 다시 실행하지 못하게 한다
function cleanExecArgv(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-e" || a === "--eval" || a === "-p" || a === "--print" || a === "-pe" || a === "-c" || a === "--check") { i++; continue; }
    if (/^--(eval|print)=/.test(a)) continue;
    out.push(a);
  }
  return out;
}
// 실행기가 띄운 프로세스 안에서 또 실행기가 켜지면 바로 멈춘다(무한 증식 방지)
if (process.env.DUSK_CELLAR_LAUNCHER === "1") { log("실행기 안에서 또 실행기를 켜려 해서 멈춰요(무한 증식 방지)"); process.exit(1); }

function findRisu() {
  const given = opt("--risu", process.env.CELLAR_RISU_ENTRY);
  const cands = given ? [given] : [
    path.join(process.cwd(), "server", "node", "server.cjs"),
    path.join(__dirname, "server", "node", "server.cjs"),
    path.join(__dirname, "..", "server", "node", "server.cjs"),
  ];
  for (const c of cands) { const p = path.resolve(c); if (fs.existsSync(p)) return p; }
  return null;
}
const entry = findRisu();
if (!entry) {
  log("리스 시작 파일(server/node/server.cjs)을 못 찾았어요. 리스 폴더에서 실행하거나 --risu 경로를 주세요.");
  process.exit(66);
}
// 리스 폴더 = server/node/server.cjs 의 두 단계 위 (리스가 기대하는 작업 폴더)
const risuRoot = path.basename(path.dirname(entry)) === "node" && path.basename(path.dirname(path.dirname(entry))) === "server" ? path.dirname(path.dirname(path.dirname(entry))) : path.dirname(entry);

const dataDir = opt("--data-dir", path.join(__dirname, "dusk-data"));
// RisuBard는 RISUBARD_DATA_ROOT 환경변수로 데이터 폴더를 옮길 수 있다(없으면 <리스>/save). 환경변수는 리스 자식 프로세스와 같이 물려받는다.
const saveDir = path.resolve(opt("--save-dir", process.env.RISUBARD_DATA_ROOT?.trim() || path.join(risuRoot, "save")));
let stopping = false, restoring = false;
log(`리스 시작: ${path.relative(process.cwd(), entry) || entry}`);
let risu = null;
// 지난번에 복원하다 실행기가 죽었으면 리스를 켜기 전에 이어서 끝낸다
function readPendingAtBoot() { try { const p = JSON.parse(fs.readFileSync(path.join(dataDir, "restore.pending.json"), "utf8")); return p?.id ? p : null; } catch { return null; } }
function startRisu() {
  risu = spawn(process.execPath, [...cleanExecArgv(process.execArgv), entry, ...pass], { cwd: risuRoot, stdio: "inherit", env: { ...process.env, DUSK_CELLAR_LAUNCHER: "1" } });
  const me = risu;
  me.on("exit", (code, sig) => {
    if (restoring) return;   // 복원하려고 멈춘 것
    stopping = true;
    clearTimeout(restartTimer);
    if (dusk) dusk.kill("SIGTERM");
    log(`리스가 꺼졌어요(${sig ?? code}). Dusk Cellar도 끕니다.`);
    setTimeout(() => process.exit(code ?? (sig ? 1 : 0)), 300);
  });
  me.on("error", (e) => { log("리스를 켜지 못했어요:", e.message); shutdown("SIGTERM"); process.exit(1); });
}
const pendingAtBoot = readPendingAtBoot();
if (!pendingAtBoot) startRisu();
const exitOf = (child, ms = 10_000) => new Promise((r) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return r();
  child.once("exit", () => { clearTimeout(t); r(); });
  // SIGTERM을 무시하는 프로세스가 복원을 영원히 막지 않게, 시간이 지나면 강제로 끈다
  const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, ms); t.unref?.();
});

// 복원: 리스·Cellar를 멈추고 → 지금 상태를 자동 백업 → 고른 백업으로 맞춘 뒤 → 다시 켠다.
//   · 멈추기 전에 백업이 온전한지 점검한다(어긋나면 시작하지 않고 리스는 그대로 둔다).
//   · 도중에 실패하면 '복원 전 자동' 백업으로 되돌린다. 실행기가 도중에 죽어도 다음에 켜질 때 이어서 끝낸다(restore.pending.json).
//   · 진행 상황은 restore-status.json에 남겨 플러그인이 읽는다.
const pendingFile = path.join(dataDir, "restore.pending.json"), statusFile = path.join(dataDir, "restore-status.json");
const readJsonFile = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const writeJsonFile = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + ".tmp", JSON.stringify(o)); fs.renameSync(f + ".tmp", f); };
const setStatus = (id, patch) => { try { writeJsonFile(statusFile, { ...(readJsonFile(statusFile)?.id === id ? readJsonFile(statusFile) : { id, at: Date.now() }), ...patch, updatedAt: Date.now() }); } catch { /* 상태 기록 실패는 무시 */ } };
async function doRestore(id, resume = false) {
  if (restoring || stopping) return;
  restoring = true;
  let stopped = resume, hold = false;   // 이어서 하는 경우엔 리스를 아직 안 켠 상태. hold: 되돌리기까지 실패하면 반쯤 바뀐 세이브로 리스를 켜지 않는다
  const { createBackups } = require("./backup.cjs");
  const b = createBackups({ dataDir, saveDir, keep: Number(opt("--keep", 5)) + 1 || 6, log });
  try {
    clearTimeout(restartTimer);
    let pend = resume ? readJsonFile(pendingFile) : null;
    if (resume) {
      pend.attempts = (pend.attempts ?? 0) + 1;
      if (pend.attempts > 2) { log("복원을 이어서 하려 했지만 두 번 넘게 실패해서 포기해요. 리스는 지금 상태로 켭니다. '복원 전 자동' 백업으로 되돌릴 수 있어요"); setStatus(id, { phase: "failed", error: "복원이 도중에 계속 끊겨서 멈췄어요. '복원 전 자동' 백업이 있으니 그걸로 되돌려 주세요" }); fs.rmSync(pendingFile, { force: true }); return; }
      writeJsonFile(pendingFile, pend);
      log(`끊긴 복원을 이어서 합니다: ${id} (${pend.attempts}번째)`);
    } else {
      setStatus(id, { phase: "verifying" });
      await b.verify(id);   // 어긋나면 여기서 던지고, 리스는 아직 안 멈췄다
      pend = { id, at: Date.now(), attempts: 0 };
      writeJsonFile(pendingFile, pend);
      log(`복원 시작: ${id} — 리스를 잠깐 멈춥니다`);
      const r = risu, d = dusk;
      stopped = true;
      if (r && r.exitCode === null) r.kill("SIGTERM");
      if (d) d.kill("SIGTERM");
      await Promise.all([exitOf(r), exitOf(d)]);
    }
    setStatus(id, { phase: "running" });
    if (!pend.pre) { pend.pre = (await b.create({ label: "복원 전 자동" })).id; writeJsonFile(pendingFile, pend); }
    try {
      const res = await b.restore(id);
      log(`복원 끝: 바꾼 파일 ${res.replaced}개, 지운 파일 ${res.removed}개`);
    } catch (e) {
      log(`복원이 도중에 실패해서 '복원 전 자동' 백업(${pend.pre})으로 되돌려요:`, e?.message ?? e);
      try { await b.restore(pend.pre); }
      catch (e2) { throw Object.assign(new Error(`복원에 실패했고 원래 상태로 되돌리는 것도 실패했어요(${e2?.message ?? e2}). 리스를 켜지 않았어요. 디스크를 확인한 뒤 서버를 다시 시작하면 복원을 이어서 시도해요`), { holdRisu: true }); }
      throw new Error(`복원에 실패해서 원래 상태로 되돌렸어요: ${e?.message ?? e}`);
    }
    fs.rmSync(pendingFile, { force: true });
    setStatus(id, { phase: "done", error: "" });
  } catch (e) {
    const msg = String(e?.message ?? e);
    log("복원 실패:", msg);
    setStatus(id, { phase: "failed", error: msg });
    if (e?.holdRisu) hold = true;
    else if (stopped) { /* 되돌리기까지 했거나, 아직 아무것도 안 바꿨다 → pending은 지운다 */ fs.rmSync(pendingFile, { force: true }); }
  } finally {
    restoring = false;
    if (!stopping && stopped && !hold) { startRisu(); fails = 0; startDusk(); }
  }
}

let dusk = null, fails = 0, restartTimer = null, planned = false;
function startDusk() {
  if (stopping || flag("--no-dusk")) return;
  const args = [__filename, "--role-server", ...(flag("--require-token") ? ["--require-token"] : []), "--dusk-port", opt("--dusk-port", "6011"), "--dusk-host", opt("--dusk-host", "127.0.0.1"), "--data-dir", dataDir, "--save-dir", saveDir, "--keep", opt("--keep", "5"), "--risu-port", opt("--risu-port", process.env.PORT || "7777"), "--host-dir", risuRoot];
  const t0 = Date.now();
  dusk = spawn(process.execPath, args, { stdio: ["ignore", "inherit", "inherit", "ipc"], env: process.env });
  dusk.on("message", (m) => {
    if (m?.type === "restore" && typeof m.id === "string") doRestore(m.id);
    else if (m?.type === "restart" && !restoring && !stopping) { planned = true; fails = 0; log("업데이트·재시작 요청 — Dusk Cellar만 다시 켭니다"); dusk?.kill("SIGTERM"); }
  });
  dusk.on("exit", (code) => {
    dusk = null;
    if (planned && !stopping && !restoring) { planned = false; startDusk(); return; }
    if (stopping || restoring) return;
    if (code === 78) { log("Dusk Cellar를 켜지 못했어요(포트 사용 중). 리스는 그대로 돌아요."); return; }
    if (Date.now() - t0 > 60_000) fails = 0;   // 1분 넘게 잘 돌았으면 실패 횟수 초기화
    if (++fails > 5) { log("Dusk Cellar가 계속 꺼져요. 리스는 그대로 돌고, 5분마다 다시 시도해요."); restartTimer = setTimeout(startDusk, 300_000); return; }
    const wait = Math.min(30_000, 1000 * 2 ** (fails - 1));
    log(`Dusk Cellar가 꺼졌어요(코드 ${code}). ${Math.round(wait / 1000)}초 뒤 다시 켜요.`);
    restartTimer = setTimeout(startDusk, wait);
  });
}
if (pendingAtBoot) doRestore(pendingAtBoot.id, true); else startDusk();

function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  clearTimeout(restartTimer);
  setTimeout(() => { try { dusk?.kill("SIGKILL"); risu?.kill("SIGKILL"); } catch {} process.exit(0); }, 15_000).unref();   // 자식이 안 꺼져도 15초 뒤엔 끝낸다
  if (dusk) dusk.kill("SIGTERM");
  if (risu && risu.exitCode === null) risu.kill(sig);
  else if (restoring) setTimeout(() => process.exit(0), 300);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
