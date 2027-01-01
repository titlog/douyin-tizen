/* H.264 上限管到横屏的宽（2026-12-13）的离线验证。deploy.sh、release.sh 卡着它。
 *
 * y3rrw5dv：一台学到了「高过 1088 的 H.264 解不了」的 Tizen 5.5，一条 2538x1080 的 H.264 出了画面、播放头 26 秒没走，
 * 整条都在缓冲里、没有报错，被当成「放不了（卡住）」跳过。参考机什么宽的都解得了，这条路在它上面走不到，所以在设备之外测：
 *   - feed.js 的 ratioFor：有上限时竖屏挑高不过 1088 的档、横屏挑宽不过 1920 的档（档按短边给），没上限一律 1080p；
 *   - h264Failed(h, w)：高过 1088 或宽过 1920 的失败都学到上限，1920x1080 的不学；
 *   - player.js 的看门狗：宽过 1920 的 H.264 出画面后一点没走、缓冲满 → 学到上限、这一条矮一档重放，不报「放不了」；
 *     不宽的、走过一段再停的、在等数据的照旧报卡住。
 *
 *   node tools/h264cap-verify.mjs
 */
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const FEED = read("../app/js/feed.js"), PLAYER = read("../app/js/player.js");
let failures = 0;
async function t(name, fn) {
  try { await fn(); console.log("✓ " + name); }
  catch (e) { failures++; console.log("✗ " + name + "\n    " + String(e && e.stack || e).split("\n").slice(0, 6).join("\n    ")); }
}
const flush = () => new Promise((r) => setImmediate(r));

/* 一台假电视：feed.js + player.js；MSE 用假的（show 回一个槽），时钟和看门狗的心跳由测试推 */
function television({ cap = false, dims = { vw: 2538, vh: 1080, vcodec: "avc1.640032" }, ahead = 13.9, saved = {} } = {}) {
  const logs = [], errors = [], shows = [], timers = [];
  let clock = 1_000_000;
  class FakeDate extends Date { static now() { return clock; } }
  class Video {
    constructor() { this.l = {}; this.currentTime = 0; this.videoWidth = 0; this.videoHeight = 0; this.readyState = 3; this.networkState = 1;
      this.error = null; this.paused = true; this.src = ""; this.currentSrc = ""; this.style = {}; this.buffered = { length: 0 }; this.duration = 14; }
    addEventListener(n, f) { (this.l[n] = this.l[n] || []).push(f); }
    removeEventListener(n, f) { this.l[n] = (this.l[n] || []).filter((g) => g !== f); }
    fire(n) { (this.l[n] || []).slice().forEach((f) => f()); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute() { this.src = ""; }
    load() {}
  }
  const el = new Video();
  const store = new Map(Object.entries(saved));
  let slot = 0, detached = 0, dimsNow = null;
  const sandbox = {
    console, JSON, Math, Date: FakeDate, String, Number, Object, Array, RegExp, Error, Promise, isFinite, parseInt, encodeURIComponent, decodeURIComponent,
    setTimeout: (f, ms) => { const h = setTimeout(f, Math.min(ms, 5)); h.unref(); return h; }, clearTimeout,
    setInterval: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearInterval() {},
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    Log: { report: (k, m) => logs.push(k + ": " + m) },
    Diag: { priv: (s) => s },
    Account: { loggedIn: () => false },
    Bridge: { get: () => Promise.resolve({ status_code: 0 }) },
    MediaSource: { isTypeSupported: () => true },
    URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    Mse: {
      SLOT: 20000, init() {}, on() {}, away: () => 0, usable: () => true, whyBad: () => "", fetched: () => 5.9e6, pending: () => "", status: () => "槽里有",
      detach() { detached++; }, frameOf: () => ({ canvas: null }),
      dimsOf: () => dimsNow,
      aheadEnd: () => el.currentTime + ahead,
      show(it, startAt) {
        slot++;
        const ratio = sandbox.Feed.ratioOf(it);
        /* 矮一档的那份：按档的短边缩 */
        const e = Object.assign({ slot, base: slot * 20000, dur: 14 }, dims);
        if (ratio !== "1080p") { const r = parseInt(ratio, 10), sh = Math.min(e.vw, e.vh); e.vw = Math.round(e.vw * r / sh); e.vh = Math.round(e.vh * r / sh); }
        shows.push({ id: it.id, ratio, w: e.vw, h: e.vh });
        el.currentTime = e.base;
        el.paused = false;
        return Promise.resolve({ e, target: e.base });
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(FEED + "\nthis.Feed = Feed;", sandbox, { filename: "feed.js" });
  if (cap) { sandbox.Feed.stTall("cap"); }
  vm.runInContext(PLAYER + "\nthis.Player = Player;", sandbox, { filename: "player.js" });
  sandbox.Player.init(el);
  sandbox.Player.on("error", (why) => errors.push(why));
  const watchdog = timers.find((x) => x.ms === 1000);
  return {
    Feed: sandbox.Feed, Player: sandbox.Player, el, logs, errors, shows, detached: () => detached, dims: (d) => { dimsNow = d; },
    /* 时间往前走 ms，每秒一次看门狗心跳 */
    async run(ms) { for (let s = 0; s < ms; s += 1000) { clock += 1000; watchdog.f(); await flush(); } },
    /* 出画面：播放头挪一点点（shown 靠 tick 看到它走过 target） */
    async picture() { el.currentTime += 0.05; await flush(); await new Promise((r) => setTimeout(r, 20)); await flush(); },
  };
}
const wide = { id: "w1", uri: "v1", w: 5076, h: 2160, desc: "编的", author: "编的" };

await t("ratioFor：没上限一律 1080p", async () => {
  const tv = television();
  for (const [w, h] of [[1080, 1920], [5076, 2160], [1920, 1080], [4320, 1080]]) {
    assert.equal(tv.Feed.ratioOf({ w, h, uri: "u" }), "1080p", w + "x" + h);
  }
});

await t("ratioFor：有上限时竖屏高不过 1088、横屏宽不过 1920（档按短边给）", async () => {
  const tv = television({ cap: true });
  const want = [
    [1080, 1920, "540p"],    // 竖屏 540x960
    [720, 1280, "540p"],     // 源 720 宽：720 档是 720x1280，高过 1088
    [540, 960, "1080p"],     // 比档小的给源本身
    [1920, 1080, "1080p"],   // 1920x1080 正好
    [3840, 2160, "1080p"],   // 1080 档 1920x1080
    [5076, 2160, "720p"],    // 2.35:1：1080 档 2538 宽 → 720 档 1692
    [2400, 1080, "720p"],    // 1080 档就是源本身 2400 宽
    [1922, 1080, "720p"],    // 多两个像素也不行（宏块按 16 对齐，1922 要 121 个）
    [4320, 1080, "360p"],    // 4:1：360 档 1440 宽
    [1080, 1080, "1080p"],   // 方的
  ];
  for (const [w, h, r] of want) { assert.equal(tv.Feed.ratioOf({ w, h, uri: "u" }), r, w + "x" + h); }
});

await t("h264Failed：高过 1088 或宽过 1920 的失败学到上限，1920x1080 的不学", async () => {
  let tv = television();
  assert.equal(tv.Feed.h264Failed(1080, 1920), false);
  assert.equal(tv.Feed.h264Cap(), 0);
  assert.equal(tv.Feed.h264Failed(1080, 2538), true);
  assert.equal(tv.Feed.h264Cap(), 1088);
  tv = television();
  assert.equal(tv.Feed.h264Failed(1920, 1080), true, "竖屏照旧（只给高也行）");
  tv = television();
  assert.equal(tv.Feed.h264Failed(1920), true, "老调用只给高");
});

await t("宽过 1920 的 H.264 出画面后一点没走、缓冲满：学到上限、这一条 720p 重放，不报放不了", async () => {
  const tv = television();
  tv.Player.play(wide, "下键", 0);
  await flush();
  await tv.picture();
  assert.ok(tv.Player.state().shown, "出画面了：\n" + tv.logs.join("\n"));
  await tv.run(16000);
  assert.deepEqual(tv.errors, [], "不该报放不了：\n" + tv.logs.join("\n"));
  assert.equal(tv.Feed.h264Cap(), 1088);
  assert.ok(tv.logs.some((l) => /^播放: 这台电视的 H\.264 解码器放不了 2538 宽的画面（出画面后播放头 12 秒没走，前方缓冲 13\.9s，readyState=3）：以后竖屏片高不过 1088、横屏片宽不过 1920，这一条要 720p 重放/.test(l)),
            tv.logs.join("\n"));
  assert.equal(tv.shows.map((s) => s.ratio + " " + s.w + "x" + s.h).join(" → "), "1080p 2538x1080 → 720p 1692x720");
  assert.equal(tv.detached(), 1, "拆掉重建 MSE");
  await tv.picture();
  assert.ok(tv.logs.some((l) => /^到画面: .*·矮一档 档=720p .*1692x720/.test(l)), tv.logs.join("\n"));
});

await t("不宽的（1920x1080）出画面后一点没走：照旧报卡住，不学上限", async () => {
  const tv = television({ dims: { vw: 1920, vh: 1080, vcodec: "avc1.640028" } });
  tv.Player.play({ id: "n1", uri: "v2", w: 1920, h: 1080, desc: "编的", author: "编的" }, "下键", 0);
  await flush();
  await tv.picture();
  await tv.run(16000);
  assert.deepEqual(tv.errors, ["卡住"]);
  assert.equal(tv.Feed.h264Cap(), 0);
});

await t("宽的但走过一段再停：照旧报卡住（那不是解不了）", async () => {
  const tv = television();
  tv.Player.play(wide, "下键", 0);
  await flush();
  await tv.picture();
  tv.el.currentTime += 3;
  await tv.run(1000);
  await tv.run(16000);
  assert.deepEqual(tv.errors, ["卡住"], tv.logs.join("\n"));
  assert.equal(tv.Feed.h264Cap(), 0);
});

await t("宽的、缓冲不够（在等数据）：照旧走卡住", async () => {
  const tv = television({ ahead: 0.5 });
  tv.Player.play(wide, "下键", 0);
  await flush();
  await tv.picture();
  await tv.run(16000);
  assert.deepEqual(tv.errors, ["卡住"], tv.logs.join("\n"));
  assert.equal(tv.Feed.h264Cap(), 0);
});

await t("H.265 的宽片卡住：不学 H.264 的上限", async () => {
  const tv = television({ dims: { vw: 2538, vh: 1080, vcodec: "hvc1.1.6.L120.90" } });
  tv.Player.play(wide, "下键", 0);
  await flush();
  await tv.picture();
  await tv.run(16000);
  assert.deepEqual(tv.errors, ["卡住"]);
  assert.equal(tv.Feed.h264Cap(), 0);
});

await t("已经放成过高的（tallOk）的电视：宽片卡住不学上限，照旧报卡住", async () => {
  const tv = television();
  tv.Feed.h264Played(1920);
  tv.Player.play(wide, "下键", 0);
  await flush();
  await tv.picture();
  await tv.run(16000);
  assert.deepEqual(tv.errors, ["卡住"]);
  assert.equal(tv.Feed.h264Cap(), 0);
});

/* 2026-12-30，QRHP-7G6K（Tizen 6.5）：放成过一条 1080x1440 就当多高都行，每条 1080x1920 都报错 3，三次之后整场改走 src */
await t("只放成过 1440 高的：1920 高的失败照样学到上限，不高于 1440 的不学", async () => {
  const tv = television();
  assert.ok(!tv.Feed.h264Played(1440));
  assert.equal(tv.Feed.h264Failed(1440, 1080), false, "放成过这么高的");
  assert.equal(tv.Feed.h264Failed(1920, 1080), true);
  assert.equal(tv.Feed.ratioOf({ w: 1080, h: 1920, uri: "u" }), "540p");
  assert.equal(tv.Feed.h264Tall(1920), false);
  assert.equal(tv.Feed.h264Tall(1440), true);
  assert.equal(tv.Feed.h264Played(1500), false, "够不着上次失败的高度：上限留着");
  assert.equal(tv.Feed.h264Cap(), 1088);
  assert.equal(tv.Feed.h264Played(1920), true, "1920 高的放成了：上限作废");
  assert.equal(tv.Feed.h264Cap(), 0);
  assert.equal(tv.Feed.h264Failed(2560, 1440), false, "放成过 1920 高的什么都不学");
});

await t("只放成过 1440 高的：1080x1920 在 MSE 里元素报错 3 → 当场矮一档重放，不算管线坏、不改走 src", async () => {
  const tv = television({ dims: { vw: 1080, vh: 1920, vcodec: "avc1.640032" } });
  tv.Feed.h264Played(1440);
  tv.dims({ w: 1080, h: 1920, codec: "avc1.640032" });
  tv.Player.play({ id: "t1", uri: "v3", w: 1080, h: 1920, desc: "编的", author: "编的" }, "下键", 0);
  await flush();
  await tv.picture();
  tv.el.error = { code: 3, message: "" };
  tv.el.fire("error");
  await flush();
  assert.deepEqual(tv.errors, [], tv.logs.join("\n"));
  assert.equal(tv.shows.map((s) => s.ratio).join(" → "), "1080p → 540p", tv.logs.join("\n"));
  assert.ok(!tv.logs.some((l) => /管线坏了/.test(l)), tv.logs.join("\n"));
});

await t("旧版存的 \"1\"（放成过、不知多高）：当没放成过；存着的上限和高度重开还在", async () => {
  const a = television({ saved: { "dy.h264tall": "1" } });
  assert.equal(a.Feed.h264Failed(1920, 1080), true);
  const b = television({ saved: { "dy.h264tall": "1440", "dy.h264cap": JSON.stringify({ h: 1088, f: 1920, at: 1_000_000 }) } });
  assert.equal(b.Feed.h264Cap(), 1088);
  assert.equal(b.Feed.h264Best(), 1440);
  const c = television({ saved: { "dy.h264tall": "1920", "dy.h264cap": JSON.stringify({ h: 1088, at: 1_000_000 }) } });
  assert.equal(c.Feed.h264Cap(), 0);
});

console.log(failures ? failures + " 项失败" : "全部通过");
process.exit(failures ? 1 : 0);
