const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createBackups, scan } = require("../backup.cjs");

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dusk-bk-")));
const put = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const read = (p) => fs.readFileSync(p, "utf8");
function world() {
  const root = tmp(), save = path.join(root, "save"), data = path.join(root, "dusk-data");
  put(path.join(save, "database.bin"), "db-1");
  put(path.join(save, "kv", "manifest.json"), '{"a":1}');
  put(path.join(save, "kv", "objects", "ab", "abc"), "IMG".repeat(1000));
  put(path.join(data, "mem", "x.mem"), "mem-1");
  let t = new Date("2026-11-03T01:00:00Z");
  const b = createBackups({ dataDir: data, saveDir: save, keep: 3, now: () => t });
  return { root, save, data, b, later: (s) => { t = new Date(t.getTime() + s * 1000); } };
}

test("첫 백업은 전부 복사, 다음 백업은 바뀐 파일만 복사하고 나머지는 하드링크", async () => {
  const w = world();
  const a = await w.b.create();
  assert.equal(a.files, 4); assert.equal(a.copied, 4); assert.equal(a.linked, 0);
  put(path.join(w.save, "database.bin"), "db-2-longer");
  w.later(60);
  const b2 = await w.b.create({ label: "두 번째" });
  assert.equal(b2.copied, 1); assert.equal(b2.linked, 3);
  const img1 = path.join(w.data, "backups", a.id, "save", "kv", "objects", "ab", "abc");
  const img2 = path.join(w.data, "backups", b2.id, "save", "kv", "objects", "ab", "abc");
  assert.equal(fs.statSync(img1).ino, fs.statSync(img2).ino, "같은 파일을 공유");
  assert.equal(read(path.join(w.data, "backups", a.id, "save", "database.bin")), "db-1", "예전 백업은 그대로");
  const list = w.b.list();
  assert.deepEqual(list.map((x) => x.id), [b2.id, a.id]);
  assert.equal(list[0].label, "두 번째");
});

test("백업은 리스 파일과 링크하지 않는다(리스가 제자리에서 고쳐 써도 백업은 안전)", async () => {
  const w = world();
  const a = await w.b.create();
  fs.writeFileSync(path.join(w.save, "kv", "manifest.json"), '{"a":2}');   // 같은 inode에 덮어쓰기
  assert.equal(read(path.join(w.data, "backups", a.id, "save", "kv", "manifest.json")), '{"a":1}');
});

test("복원: 다른 파일만 바꾸고, 백업에 없는 파일은 지우고, 기억도 되돌린다", async () => {
  const w = world();
  const a = await w.b.create();
  put(path.join(w.save, "database.bin"), "db-broken");
  put(path.join(w.save, "kv", "objects", "zz", "new"), "N");
  put(path.join(w.data, "mem", "x.mem"), "mem-2");
  fs.rmSync(path.join(w.save, "kv", "manifest.json"));
  const r = await w.b.restore(a.id);
  assert.equal(read(path.join(w.save, "database.bin")), "db-1");
  assert.equal(read(path.join(w.save, "kv", "manifest.json")), '{"a":1}');
  assert.equal(fs.existsSync(path.join(w.save, "kv", "objects", "zz")), false, "새로 생긴 파일·빈 폴더는 사라짐");
  assert.equal(read(path.join(w.data, "mem", "x.mem")), "mem-1");
  assert.equal(r.removed, 1); assert.equal(r.replaced, 3);
  // 복원 후에는 파일 정보가 백업과 같아서, 다음 백업은 전부 링크
  w.later(60);
  const again = await w.b.create();
  assert.equal(again.copied, 0);
  // 복원한 파일을 고쳐도 백업은 그대로(복사로 되돌렸기 때문)
  fs.writeFileSync(path.join(w.save, "database.bin"), "edit");
  assert.equal(read(path.join(w.data, "backups", a.id, "save", "database.bin")), "db-1");
});

test("보관 개수를 넘으면 오래된 백업부터 지운다", async () => {
  const w = world();
  const made = [];
  for (let i = 0; i < 5; i++) { put(path.join(w.save, "database.bin"), "db-" + i); made.push((await w.b.create()).id); w.later(60); }
  assert.deepEqual(w.b.list().map((x) => x.id), made.slice(2).reverse());
  assert.equal(read(path.join(w.data, "backups", made[4], "save", "kv", "objects", "ab", "abc")), "IMG".repeat(1000), "링크 원본을 지워도 남은 백업은 멀쩡");
});

test("작업으로 돌리면 상태를 볼 수 있고, 동시에 두 번은 안 된다", async () => {
  const w = world();
  const j = w.b.startCreate({});
  assert.throws(() => w.b.startCreate({}), (e) => e.status === 409);
  while (!j.finishedAt) await new Promise((r) => setTimeout(r, 10));
  assert.equal(j.error, ""); assert.equal(j.result.files, 4); assert.equal(w.b.status().done, 4);
});

test("잘못된 이름·없는 백업은 거절", async () => {
  const w = world();
  await assert.rejects(w.b.restore("../../etc"), (e) => e.status === 400);
  await assert.rejects(w.b.restore("20260101-000000"), (e) => e.status === 404);
  await assert.rejects(w.b.remove("x"), (e) => e.status === 404);
});

test("scan: 파일만, 크기와 수정 시각", async () => {
  const w = world();
  const s = await scan(w.save);
  assert.deepEqual(Object.keys(s).sort(), ["database.bin", "kv/manifest.json", "kv/objects/ab/abc"]);
  assert.equal(s["database.bin"][0], 4);
  assert.deepEqual(await scan(path.join(w.root, "없음")), {});
});

test("SQLite(WAL)는 온라인 백업으로 일관되게 담고, -wal·-shm은 빼고, 복원하면 지운다", async () => {
  const w = world();
  const { DatabaseSync } = require("node:sqlite");
  const dbFile = path.join(w.save, "risuai.db");
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT);");
  db.prepare("INSERT INTO kv VALUES (?, ?)").run("a", "1");     // WAL에만 있고 본 파일에는 아직 없음
  assert.ok(fs.existsSync(dbFile + "-wal"));
  const a = await w.b.create();
  const snap = path.join(w.data, "backups", a.id, "save");
  assert.equal(fs.existsSync(path.join(snap, "risuai.db-wal")), false);
  const copy = new DatabaseSync(path.join(snap, "risuai.db"), { readOnly: true });
  assert.equal(copy.prepare("SELECT v FROM kv WHERE k='a'").get().v, "1", "WAL에만 있던 내용도 담김");
  copy.close();
  db.prepare("INSERT INTO kv VALUES (?, ?)").run("b", "2");
  db.close();
  await w.b.restore(a.id);
  assert.equal(fs.existsSync(dbFile + "-wal"), false);
  const back = new DatabaseSync(dbFile, { readOnly: true });
  assert.deepEqual(back.prepare("SELECT k FROM kv ORDER BY k").all().map((r) => r.k), ["a"]);
  back.close();
});

test("RisuBard 잠금 폴더는 백업하지도 복원으로 건드리지도 않는다", async () => {
  const w = world();
  put(path.join(w.save, ".risubard-server.lock", "owner.json"), '{"pid":1}');
  const a = await w.b.create();
  assert.equal(fs.existsSync(path.join(w.data, "backups", a.id, "save", ".risubard-server.lock")), false);
  put(path.join(w.save, ".risubard-server.lock", "owner.json"), '{"pid":2}');
  await w.b.restore(a.id);
  assert.equal(read(path.join(w.save, ".risubard-server.lock", "owner.json")), '{"pid":2}');
});

test("세이브가 비었거나 없으면 백업하지 않는다", async () => {
  const w = world();
  fs.rmSync(w.save, { recursive: true });
  await assert.rejects(() => w.b.create(), /세이브/);
  fs.mkdirSync(w.save);
  await assert.rejects(() => w.b.create(), /하나도 없/);
  assert.equal(w.b.list().length, 0);
});

test("verify: 정상 백업은 통과, 파일이 빠지거나 크기가 다르면 거부", async () => {
  const w = world();
  const a = await w.b.create();
  await w.b.verify(a.id);
  const f = path.join(w.data, "backups", a.id, "save", "kv", "manifest.json");
  fs.writeFileSync(f, "x");
  await assert.rejects(() => w.b.verify(a.id));
  fs.rmSync(f);
  await assert.rejects(() => w.b.verify(a.id));
});

test("복원: 없던 파일은 지우고 바뀐 파일은 되돌린다(순서: 덮어쓰기 후 삭제)", async () => {
  const w = world();
  const a = await w.b.create();
  put(path.join(w.save, "database.bin"), "broken!!");
  put(path.join(w.save, "extra.bin"), "x");
  await w.b.restore(a.id);
  assert.equal(read(path.join(w.save, "database.bin")), "db-1");
  assert.equal(fs.existsSync(path.join(w.save, "extra.bin")), false);
});

test("오래 남은 .tmp 백업 폴더는 새 백업 때 정리", async () => {
  const w = world();
  const stale = path.join(w.data, "backups", "old.tmp");
  put(path.join(stale, "x"), "1");
  await w.b.create();
  assert.equal(fs.existsSync(stale), false);
});

// ── Dusk 신고 #384: 서버 백업이 0/0에서 멈춰 있고 끝나지 않음 ──
const { spawn } = require("node:child_process");
const makeDb = (file, mode, mb) => {
  const { DatabaseSync } = require("node:sqlite"), db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=${mode}; CREATE TABLE t(id INTEGER PRIMARY KEY, v BLOB); CREATE TABLE n(x); BEGIN`);
  const ins = db.prepare("INSERT INTO t(v) VALUES (?)"), buf = Buffer.alloc(20000, 7);
  for (let i = 0; i < mb * 50; i++) ins.run(buf);
  db.exec("COMMIT"); db.close();
};
// 다른 프로그램(리스)이 ms마다 DB에 쓴다
async function writer(file, ms) {
  const p = spawn(process.execPath, ["--no-warnings", "-e", `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(${JSON.stringify(file)});d.exec("PRAGMA busy_timeout=2000");let ok=0,bad=0;setInterval(()=>{try{d.exec("INSERT INTO n VALUES(1)");ok++}catch{bad++}if(ok===1)console.log("go")},${ms});process.on("message",()=>{process.send({ok,bad});process.exit()})`], { stdio: ["ignore", "pipe", "inherit", "ipc"] });
  await new Promise((r) => p.stdout.once("data", r));
  return { stop: () => new Promise((r) => { p.once("message", r); p.send("끝"); }), kill: () => p.kill() };
}
const finish = async (b, sec) => { const end = Date.now() + sec * 1000; while (!b.status().finishedAt && Date.now() < end) await new Promise((r) => setTimeout(r, 2)); return b.status(); };

test("#384: 리스가 DB에 쉬지 않고 쓰는 동안에도 백업이 끝나고(WAL), 리스의 저장을 막지 않는다", async () => {
  const w = world(), f = path.join(w.save, "risuai.db"); makeDb(f, "WAL", 60);
  const wr = await writer(f, 5);
  try {
    w.b.startCreate({}); const j = await finish(w.b, 20);
    assert.ok(j.finishedAt, "20초 안에 끝난다"); assert.equal(j.error, ""); assert.equal(j.done, j.total); assert.equal(j.db, null);
    const s = await wr.stop(); assert.ok(s.ok > 0); assert.equal(s.bad, 0, "백업하는 동안 막힌 저장이 없다");
    const { DatabaseSync } = require("node:sqlite"), c = new DatabaseSync(path.join(w.data, "backups", j.result.id, "save", "risuai.db"), { readOnly: true });
    assert.equal(c.prepare("PRAGMA integrity_check").get().integrity_check, "ok"); assert.equal(c.prepare("SELECT count(*) AS n FROM t").get().n, 3000); c.close();
  } finally { wr.kill(); }
});
test("#384: DB를 담는 동안 파일 수와 담은 양이 보인다(0/0으로 있지 않는다)", async () => {
  const w = world(); makeDb(path.join(w.save, "risuai.db"), "WAL", 60); w.b.startCreate({}); const seen = []; const j = w.b.status();
  while (!j.finishedAt) { if (j.db) seen.push([j.total, j.db.name, j.db.done, j.db.total]); await new Promise((r) => setImmediate(r)); }
  assert.equal(j.error, ""); assert.ok(seen.length); assert.ok(seen.every(([n, name]) => n === 4 && name === "risuai.db"), "세이브 파일 4개를 처음부터 안다");
  assert.ok(seen.some(([, , d, t]) => d > 0 && d < t), "중간 진행이 보인다"); for (let i = 1; i < seen.length; i++) assert.ok(seen[i][2] >= seen[i - 1][2], "뒤로 가지 않는다");
});
test("#384: 다른 프로그램이 DB를 통째로 잠갔으면 기다리지 않고 까닭을 말한다", async () => {
  const w = world(), f = path.join(w.save, "risuai.db"); makeDb(f, "DELETE", 1);
  const { DatabaseSync } = require("node:sqlite"), lock = new DatabaseSync(f); lock.exec("BEGIN EXCLUSIVE");
  try { w.b.startCreate({}); const j = await finish(w.b, 10); assert.ok(j.finishedAt); assert.match(j.error, /잠그고 있어서/); } finally { lock.exec("ROLLBACK"); lock.close(); }
  assert.equal(w.b.list().length, 0); assert.ok((await w.b.create()).id, "풀리면 다시 된다");
});
test("#384: WAL이 아닌 DB에 계속 쓰면 끝나거나 까닭을 말하고 그만둔다(끝없이 되풀이하지 않는다)", async () => {
  const w = world(), f = path.join(w.save, "other.db"); makeDb(f, "DELETE", 120); const wr = await writer(f, 1);
  try { w.b.startCreate({}); const j = await finish(w.b, 30); assert.ok(j.finishedAt, "30초 안에 결론이 난다"); if (j.error) assert.match(j.error, /계속 저장해서/); } finally { wr.kill(); }
});
test("디스크 확인은 DB를 담기 전에 한 번만 센다(담은 뒤에 재면 DB 크기만큼을 두 번 요구했다)", async () => {
  const w = world(), fsp = require("node:fs/promises"), was = fsp.statfs, MB = 1048576; makeDb(path.join(w.save, "risuai.db"), "WAL", 8);
  const size = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).reduce((n, e) => n + fs.statSync(path.join(e.parentPath ?? e.path, e.name)).size, 0) : 0;
  let room = 12 * MB; fsp.statfs = async () => ({ blocks: 1000, bsize: 1, bavail: 2 * 1024 ** 3 + room - size(path.join(w.data, "backups")) });
  try { assert.ok((await w.b.create()).id, "8MB를 담을 12MB가 있으면 된다"); room = 14 * MB; await assert.rejects(w.b.create(), /디스크 공간이 부족/, "정말 모자라면 담기 전에 말한다"); } finally { fsp.statfs = was; }
});
