/* 离开再回来不算「等了多久」的离线验证（2027-01-01）。deploy.sh、release.sh 卡着它。
 *
 * 切到别的应用时电视把这一页整个停住：计时器不跳、请求不走；回来时墙上的钟已经过去几分钟，到点的计时器一起补跑。2026-12-31 g8ekhyex
 * （Tizen 5.5）：刚打开、第一条还没出画面就离开 60 秒，回来时开头早就转好了，看门狗却说「60 秒还没出画面」，跳过；5tfzmz2r 离开 160 秒，
 * 看门狗跳得比 visibilitychange 还早，在途的请求也当场「120 秒没回完」。
 * 这里用真的 feed.js、mse.js、player.js，假的是时钟、XHR、MediaSource。停住 = 钟往前跳、什么都不跑（suspend）。
 *
 *   node tools/away-verify.mjs
 */
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const FEED = read("../app/js/feed.js"), MSE = read("../app/js/mse.js"), PLAYER = read("../app/js/player.js");
let failures = 0;
async function t(name, fn) {
  try { await fn(); console.log("✓ " + name); }
  catch (e) { failures++; console.log("✗ " + name + "\n    " + String(e && e.stack || e).split("\n").slice(0, 6).join("\n    ")); }
}
const flush = async () => { for (let i = 0; i < 6; i++) { await new Promise((r) => setImmediate(r)); } };

function television() {
  let now = 1_800_000_000_000, nextId = 0;
  const timers = new Map(), logs = [], errors = [], xhrs = [], docL = {};
  const add = (f, ms, every) => { const id = ++nextId; timers.set(id, { f, at: now + Math.max(0, ms || 0), every }); return id; };
  class Target {
    constructor() { this.l = {}; }
    addEventListener(n, f) { (this.l[n] = this.l[n] || []).push(f); }
    removeEventListener(n, f) { this.l[n] = (this.l[n] || []).filter((g) => g !== f); }
    fire(n, ev) { (this.l[n] || []).slice().forEach((f) => f(ev || {})); }
  }
  class Video extends Target {
    constructor() { super(); Object.assign(this, { currentTime: 0, videoWidth: 0, videoHeight: 0, readyState: 0, networkState: 2, error: null, paused: true, seeking: false,
      src: "", currentSrc: "", style: {}, buffered: { length: 0 }, seekable: { length: 0 }, duration: NaN }); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute() { this.src = ""; }
    load() {}
  }
  class MediaSource extends Target {
    constructor() { super(); this.readyState = "closed"; add(() => { this.readyState = "open"; this.fire("sourceopen"); }, 5); }
    static isTypeSupported() { return true; }
  }
  /* 请求：发出去就挂着，测试说怎么收场。timeout 和真的一样按墙上的钟算，停住的那段也算在里面。 */
  class XHR {
    open(m, url) { this.url = url; }
    setRequestHeader(k, v) { if (k === "Range") { const r = /bytes=(\d+)-(\d+)/.exec(v); this.from = +r[1]; this.to = +r[2]; } }
    getResponseHeader(k) { return k === "Content-Range" && this.status === 206 ? `bytes ${this.from}-${this.from + this.response.byteLength - 1}/5000000` : ""; }
    send() { xhrs.push(this); this.over = false; if (this.timeout) { this.tid = add(() => this.end("ontimeout"), this.timeout); } }
    end(how) { if (this.over) { return; } this.over = true; timers.delete(this.tid); this[how] && this[how](); }
    abort() { this.end("onabort"); }
    /* 回来的是一段没有 moov 的字节：mse.js 会说「moov 不在开头」—— 到了这一步就说明请求这一关过了 */
    answers() { this.status = 206; this.responseURL = "https://cdn.example.invalid/v.mp4"; this.response = new ArrayBuffer(this.to - this.from + 1); this.end("onload"); }
  }
  const document = { hidden: false, visibilityState: "visible", addEventListener(n, f) { (docL[n] = docL[n] || []).push(f); }, createElement: () => ({ getContext: () => null }), body: { contains: () => true } };
  const el = new Video(), store = new Map();
  const sandbox = {
    console, JSON, Math, String, Number, Object, Array, RegExp, Error, Promise, isFinite, parseInt, encodeURIComponent, decodeURIComponent, DataView, Uint8Array, ArrayBuffer,
    Date: class extends Date { constructor(...a) { super(...(a.length ? a : [now])); } static now() { return now; } },
    setTimeout: (f, ms) => add(f, ms), clearTimeout: (id) => timers.delete(id), setInterval: (f, ms) => add(f, ms, ms), clearInterval: (id) => timers.delete(id),
    document, MediaSource, XMLHttpRequest: XHR, MP4Box: { createFile: () => ({}) },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    Log: { report: (k, m) => logs.push(k + ": " + m) }, Diag: { priv: (s) => s }, Account: { loggedIn: () => false }, Bridge: { get: () => Promise.resolve({ status_code: 0 }) },
  };
  vm.createContext(sandbox);
  for (const [name, src] of [["Feed", FEED], ["Mse", MSE], ["Player", PLAYER]]) { vm.runInContext(src + `\nthis.${name} = ${name};`, sandbox, { filename: name.toLowerCase() + ".js" }); }
  sandbox.Player.init(el);
  sandbox.Player.on("error", (why) => errors.push(why));
  const due = (end) => [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
  const tv = {
    Mse: sandbox.Mse, Player: sandbox.Player, el, logs, errors, xhrs, last: () => xhrs[xhrs.length - 1],
    async run(ms) {
      const end = now + ms;
      for (let d; (d = due(end));) {
        now = Math.max(now, d[1].at);
        if (d[1].every) { d[1].at = now + d[1].every; } else { timers.delete(d[0]); }
        d[1].f();
        await flush();
      }
      now = end;
    },
    visible(on) { document.hidden = !on; document.visibilityState = on ? "visible" : "hidden"; (docL.visibilitychange || []).forEach((f) => f()); },
    /* 离开 ms：先藏起来（有的电视回来时事件晚到：late），钟往前跳，什么都不跑 */
    async away(ms, { late = false, untold = false } = {}) {
      if (!untold) { this.visible(false); }
      now += ms;
      if (!late && !untold) { this.visible(true); }
      await this.run(20);                      // 到点的计时器一起补跑
      if (late) { await this.run(1000); this.visible(true); }
    },
  };
  return tv;
}
const clip = (id) => ({ id, uri: "v" + id, w: 1920, h: 1080, dur: 60000, desc: "编的" + id, author: "编的" });
const skipped = (tv) => tv.errors.join(" / ");

for (const [how, opt] of [["事件先到", {}], ["看门狗先跑、事件晚一秒", { late: true }], ["没有事件", { untold: true }]]) {
  await t("还没出画面就离开 3 分钟（" + how + "）：回来不跳过；在途的请求断了重新取，不算放不了", async () => {
    const tv = television(), a = clip("a");
    tv.Player.play(a, "推荐", 0);
    await tv.run(1000);
    assert.equal(tv.xhrs.length, 1);
    await tv.away(180000, opt);
    await tv.run(1500);
    assert.equal(skipped(tv), "", tv.logs.join("\n"));
    assert.equal(tv.xhrs.length, 2, "重新取了一次：\n" + tv.logs.join("\n"));
    assert.ok(tv.logs.some((l) => /取开头时页面离开了 1(79|80) 秒，请求断了（(120|15) 秒没/.test(l)), tv.logs.join("\n"));
    tv.last().answers();
    await flush();
    assert.ok(tv.logs.some((l) => /moov 不在开头/.test(l)), "新的那次答上了，接着往下走");
  });
}

await t("刚回来时网络还没通：连接失败再试，最多三次，之后照旧说放不了", async () => {
  const tv = television();
  tv.Player.play(clip("a"), "推荐", 0);
  await tv.run(1000);
  await tv.away(90000);
  for (let i = 0; i < 3; i++) { await tv.run(2100); assert.equal(tv.xhrs.length, 2 + i); assert.equal(skipped(tv), ""); tv.last().end("onerror"); await flush(); }
  await tv.run(2100);
  assert.equal(tv.xhrs.length, 4, "一共四次");
  assert.match(skipped(tv), /连接失败/);
});

await t("没离开过：连接失败、15 秒没有新字节，照旧当场算放不了，不多试", async () => {
  for (const end of [(tv) => tv.last().end("onerror"), () => {}]) {
    const tv = television();
    tv.Player.play(clip("a"), "推荐", 0);
    await tv.run(1000);
    end(tv);
    await tv.run(16000);
    assert.equal(tv.xhrs.length, 1);
    assert.match(skipped(tv), /连接失败|15 秒没收到新字节|卡住/);
  }
});

await t("离开过的那一条回来之后真的卡住：看门狗照样判，从回来算起", async () => {
  const tv = television();
  tv.Player.play(clip("a"), "推荐", 0);
  await tv.run(5000);
  await tv.away(600000);
  await tv.run(5000);
  assert.equal(skipped(tv), "");
  await tv.run(30000);
  assert.match(skipped(tv), /卡住|15 秒没收到新字节/);
});

await t("字节一直在来却 60 秒不出画面：照旧放弃（太慢），中间离开的不算进 60 秒", async () => {
  const drip = async (tv, secs) => { for (let i = 0; i < secs && !tv.errors.length; i++) { tv.n = (tv.n || 0) + 1000; tv.last().onprogress({ loaded: tv.n }); await tv.run(1000); } };
  const plain = television();
  plain.Player.play(clip("a"), "推荐", 0);
  await plain.run(100);
  await drip(plain, 59);
  assert.equal(skipped(plain), "");
  await drip(plain, 4);
  assert.match(skipped(plain), /太慢/);
  /* 30 秒 + 离开 10 秒 + 25 秒：钟上 65 秒，等了 55 秒 */
  const tv = television();
  tv.Player.play(clip("a"), "推荐", 0);
  await tv.run(100);
  await drip(tv, 30);
  await tv.away(10000);
  await drip(tv, 25);
  assert.equal(skipped(tv), "", tv.logs.join("\n"));
  await drip(tv, 9);
  assert.match(skipped(tv), /太慢/);
});

await t("「到画面」那行说清楚其中离开了多久", async () => {
  const tv = television();
  const live = { id: "L", live: true, room: "r", flv: "", m3u8: "https://x.invalid/a.m3u8", desc: "编的", author: "编的", streams: [] };
  tv.Player.play(live, "直播", 0);
  await tv.run(500);
  await tv.away(40000);
  tv.el.fire("playing");
  assert.ok(tv.logs.some((l) => /^到画面: 40\d\d\dms（其中离开了 (39|40) 秒；/.test(l)), tv.logs.join("\n"));
});

if (failures) { console.log(`\n✗ ${failures} 项失败`); process.exit(1); }
console.log("\n✓ 离开再回来全部通过");
