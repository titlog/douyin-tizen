/* 通往抖音接口的唯一一条路。
 *
 * 抖音的 /aweme/v1/web/* 全部要 a_bogus 签名，而且服务器只认「页面真在 www.douyin.com
 * 上、Referer 也是它」的请求（CLAUDE.md 里有逐项剥变量的实测表）。widget 自己是
 * file:///，Referer 伪造不了。出口是：Tizen 的 widget 可以对跨域 iframe 执行脚本
 * （2026-09-29 设备实测）。于是在一个隐藏的框里装 www.douyin.com/robots.txt —— 那里
 * 最轻的一份文档，没有脚本、不会跳转 —— 把官网自己的签名 SDK 以 <script> 注入进去，
 * 之后所有接口都用框自己的 XMLHttpRequest 以相对路径发。签名由官网 SDK 挂钩 XHR 自动
 * 加上，我们不碰签名算法：它改了，SDK 跟着改。
 */
var Bridge = (function () {
    "use strict";

    var D = "https://www.douyin.com";
    var SDKS = [
        "https://lf-security.bytegoofy.com/obj/security-secsdk/runtime_bundler_34_v2.js",
        "https://lf-c-flwb.bytetos.com/obj/rc-client-security/c-webmssdk/1.0.0.20/webmssdk.es5.js",
        "https://lf-c-flwb.bytetos.com/obj/rc-client-security/web/glue/1.0.0.64-fix.01/sdk-glue.js"
    ];
    /* bdms（加 a_bogus 的那个）官网给了三台主机，字节完全相同。只抄第一台的那一版在
     * 2026-09-29 17:45 撞上 p-pc-weboff.byteimg.com 整台超时（开发机上同样超时，不是电视的
     * 事），glue 对它重试两次就放弃，App 起不来。哪台主机是坏的是当天的天气 —— 排序，不丢弃。
     * bytetos 排第一：glue 和 webmssdk 就是从它加载的，能走到这一步它此刻就是活的。 */
    var BDMS = [
        "https://lf-c-flwb.bytetos.com/obj/rc-client-security/web/stable/1.0.1.19-fix.01/bdms.js",
        "https://lf-headquarters-speed.yhgfb-cn-static.com/obj/rc-client-security/web/stable/1.0.1.19-fix.01/bdms.js",
        "https://p-pc-weboff.byteimg.com/tos-cn-i-9r5gewecjs/bdms_1.0.1.19_fix.js"
    ];
    var CAPTCHA = [
        "https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/sec_sdk_build/4.0.28/captcha/index.js",
        "https://lf-rc2.yhgfb-cn-static.com/obj/rc-verifycenter/sec_sdk_build/4.0.28/captcha/index.js"
    ];
    var PATHS = ["^/webcast/", "^/aweme/v1/", "^/aweme/v2/", "/douplus/", "^/api/ad/v1/inspire",
                 "/v1/message/send", "^/live/", "^/captcha/", "^/ecom/", "^/luna/pc"];

    /* 官网每个请求都带的那一串。签名不校验它们，但一个「只带最少参数」的请求在风控眼里
     * 就是一个脚本 —— 让它长得像一台真实的设备。 */
    var COMMON = {
        device_platform: "webapp", aid: "6383", channel: "channel_pc_web",
        update_version_code: "170400", pc_client_type: "1", version_code: "170400",
        version_name: "17.4.0", cookie_enabled: "true", screen_width: "1920", screen_height: "1080",
        browser_language: "zh-CN", browser_platform: "Linux", browser_name: "Chrome",
        browser_version: "120.0.6099.5", browser_online: "true", engine_name: "Blink",
        engine_version: "120.0.6099.5", os_name: "Linux", os_version: "", cpu_core_num: "4",
        device_memory: "4", platform: "PC", downlink: "10", effective_type: "4g", round_trip_time: "50"
    };

    var frame = null;
    var marks = {};           // 就绪那一行的分段用时
    var readyPromise = null;
    var failures = 0;
    /* 在途的请求。重建签名桥时旧框被拿掉，框里还没回来的 XHR 一个回调都不来，只能等外面那 15 秒（2026-10-28 一台电视：作者资料
     * 11 次里 8 次「超时」，每次都在重建之后正好 15 秒）。重建时当场拒掉，GET 在新框上再发一次 */
    var inflight = [];
    function drop(entry) { var i = inflight.indexOf(entry); if (i >= 0) { inflight.splice(i, 1); } }
    /* Argus 的 403（「Blocked by ArgusSecurityPlugin …」）每次都一样：不是这一次被风控抽中，重试、重建签名桥都没用 —— 不计入连续失败 */
    function argus(e) { return /ArgusSecurityPlugin/.test(String(e && e.message)); }
    /* 像是「连不上抖音」的失败（签名桥、接口、框的报错文字）。app.js 的 waitForDouyin、grid.js 的列表失败都按它分：连不上的先等网络，
     * 一分钟还不通才当出事；别的照旧当场说、当场传（2026-12-09 起在 app.js，12-20 网格也要用，挪到这里）。 */
    var NET_RE = /连接失败|超时|无响应|框没加载上|脚本加载失败|镜像都加载不了/;

    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function withTimeout(p, ms, what) {
        return Promise.race([p, wait(ms).then(function () { throw new Error(what + " 超时"); })]);
    }
    function qs(o) {
        var out = [];
        for (var k in o) { if (o.hasOwnProperty(k)) { out.push(encodeURIComponent(k) + "=" + encodeURIComponent(o[k])); } }
        return out.join("&");
    }

    /* 匿名访客的 ttwid。在 widget 主 realm 里做：主 realm 不受 CORS 约束，而框是真正的
     * 远程页面。注册之后回调在 douyin.com 名下种 cookie（SameSite=None），进引擎的全局
     * jar，框里的请求自然带上。它是不是必要的没单独测过 —— 便宜，照官网访客的样子做。 */
    function ttwid() {
        return withTimeout(new Promise(function (ok) {
            var x = new XMLHttpRequest();
            x.open("POST", "https://ttwid.bytedance.com/ttwid/union/register/");
            x.setRequestHeader("content-type", "application/json");
            x.onload = function () {
                var cb = "";
                try { cb = JSON.parse(x.responseText).redirect_url; } catch (e) {}
                if (!cb) { Log.report("bridge", "ttwid 注册失败 status=" + x.status); ok(); return; }
                var y = new XMLHttpRequest();
                y.open("GET", cb);
                y.withCredentials = true;
                y.onloadend = function () { ok(); };
                y.send();
            };
            x.onerror = function () { Log.report("bridge", "ttwid 注册连接失败"); ok(); };
            x.send(JSON.stringify({region: "cn", aid: 6383, needFid: false, service: "www.douyin.com",
                                   migrate_info: {ticket: "", source: "node"}, cbUrlProtocol: "https", union: true}));
        }), 8000, "ttwid").catch(function (e) { Log.report("bridge", e.message); });
    }

    function openFrame() {
        return withTimeout(new Promise(function (ok) {
            if (frame && frame.parentNode) { frame.parentNode.removeChild(frame); }
            frame = document.createElement("iframe");
            frame.className = "bridge";
            frame.onload = function () { ok(frame); };
            frame.src = D + "/robots.txt";
            document.body.appendChild(frame);
        }), 15000, "框加载");
    }

    function loadScriptIn(win, src) {
        return withTimeout(new Promise(function (ok, bad) {
            var s = win.document.createElement("script");
            /* 动态插入的脚本默认 async（谁先下完谁先执行）；false 让它们并行下载、按插入顺序执行 ——
             * secsdk → webmssdk → glue 的顺序和官网页面一致。 */
            s.async = false;
            s.src = src;
            s.onload = function () { ok(); };
            s.onerror = function () { bad(new Error("脚本加载失败 " + src.split("/").pop())); };
            (win.document.head || win.document.documentElement).appendChild(s);
        }), 10000, "脚本 " + src.split("/").pop());
    }

    /* 框里没有 globalThis 就补上（2026-12-20）。Chrome 71 才有它；Tizen 5.5 是 Chromium 69、5.0 是 63。secsdk 的 runtime_bundler_34_v2.js
     * （@byted/secsdk-strategy v1.0.42，四个 UMD 模块拼成）第 3 个模块顶层有一句字节码 VM 的调用，实参对象里直接写着 `2:globalThis`
     * （别的几项都用 getter / typeof 护着）：没有它就抛 ReferenceError，整个脚本停在那儿。给作品列表、选集加 uifid、timestamp、
     * x-secsdk-web-signature 的那段（"webSign" 策略、改写 XHR / fetch 的钩子）全在它后面，一行都不执行 —— 5.5 上的 SDK「不加 uifid」、
     * 1.4.16 自己带上 uifid 之后又成了 403 Signature Not Found（2026-12-19 突尼斯那台 avvvfaky），都是这一件事。
     * 桌面测试台把框里的 globalThis 删掉（spike/desktop-harness/uifid-probe.mjs NOGT=1）：推荐流不带 uifid、作品列表不自己带 → Uifid Not Found、
     * 自己带 → Signature Not Found，框里 ReferenceError，和 5.5 的日志一模一样；补上之后放行，SDK 照常接上 uifid,timestamp,x-secsdk-web-signature。
     * 补的是框自己的 window（SDK 里 globalThis 就是指它）。bdms 里带的 core-js 之后也会补一个，可 secsdk 排在最前、早就停了。
     * gtMode 给自测 --globalthis：在有 globalThis 的引擎上先删掉，"bare" 不补（装成 5.5）、
     * "poly" 照常补。 */
    var gtMode = "", gtTold = false;
    function fixGlobalThis(win) {
        if (gtMode) { try { delete win.globalThis; } catch (e) {} }
        if (gtMode === "bare" || typeof win.globalThis !== "undefined") { return; }
        try { Object.defineProperty(win, "globalThis", {value: win, writable: true, configurable: true}); } catch (e) {}
        if (typeof win.globalThis === "undefined") { try { win.globalThis = win; } catch (e2) {} }
        if (!gtTold) {
            gtTold = true;
            Log.report("bridge", "框里没有 globalThis（Chrome 71 以前的引擎）：" + (typeof win.globalThis === "undefined" ? "补不上，签名 SDK 会装不全" : "补上了，签名 SDK 才装得全"));
        }
    }
    /* 框里的脚本出错，每个框记前三条（2026-12-20）。SDK 在老引擎上半路抛错，以前日志里一个字都没有：「就绪」照报、请求照发，只是少了参数。
     * SDK 在别的主机上，浏览器给跨域脚本的错误可能只有「Script error.」、没有文件 —— 有这一行也说明框里有东西没跑完。 */
    function frameErrors(win) {
        var n = 0;
        try {
            win.addEventListener("error", function (ev) {
                if (++n > 3) { return; }
                var f = String(ev && ev.filename || "").split("?")[0].split("/").pop();
                Log.report("bridge", "框里脚本出错：" + String(ev && ev.message || "?").slice(0, 160) + (f ? " @" + f + ":" + (ev.lineno || 0) + ":" + (ev.colno || 0) : ""));
            });
        } catch (e) {}
    }

    /* 签名后面多出来的 uid（2026-12-29）。secsdk 有两个改地址的策略：webSign 接上 uifid,timestamp,x-secsdk-web-signature，这个签名签的是整条地址；
     * diggParams 接上 uid（MD5）。谁先谁后不一定，同一台电视昨天没有 uid、今天有：uid 接在签名后面，服务器就回 403 Sign Invalid
     * （诊断日志：uid 在签名后面的 5 次全被拦，在签名前面的 3 次全放行，没有 uid 的也放行 —— BXAJ-4AJA、FSR5-GDVM）。
     * 在 SDK 底下（装 SDK 之前换掉框里的 open）把接在签名后面的那个 uid 去掉：签名签的就还是原来那条地址。签名前面的不动。
     * lateMode 给自测 --lateuid："bare" 签名后面补一个 uid、不去掉（装成被拦的样子），"fix" 补一个再照常去掉。 */
    var LATE_UID = /([?&]x-secsdk-web-signature=[^&#]*)&uid=[^&#]*/;
    var lateMode = "", lateTold = false;
    function fixLateUid(win) {
        var P = win.XMLHttpRequest && win.XMLHttpRequest.prototype, open = P && P.open;
        if (!open) { return; }
        P.open = function (method, url) {
            var a = Array.prototype.slice.call(arguments), u = String(url);
            if (lateMode && /[?&]x-secsdk-web-signature=/.test(u) && !LATE_UID.test(u)) { u = a[1] = u + "&uid=d41d8cd98f00b204e9800998ecf8427e"; }
            if (lateMode !== "bare" && LATE_UID.test(u)) {
                a[1] = u.replace(LATE_UID, "$1");
                if (!lateTold) { lateTold = true; Log.report("bridge", "签名 SDK 把 uid 接在了签名后面（这样会被拦成 Sign Invalid）：去掉了"); }
            }
            return open.apply(this, a);
        };
    }

    function installSdk(win) {
        var tStart = Date.now();
        frameErrors(win);
        fixLateUid(win);
        fixGlobalThis(win);
        var chain =Promise.all(SDKS.map(function (src) { return loadScriptIn(win, src); })).then(function () {
            marks.sdk = Date.now() - tStart;
        });
        var bdmsConf = {aid: 6383, pageId: 6241, paths: PATHS, boe: false, ddrt: 8.5, ic: 8.5};
        return chain.then(function () {
            win._SdkGlueInit({
                self: {aid: 6383, pageId: 6241},
                bdms: bdmsConf,
                verifyCenter: {interceptPathList: {include: PATHS, exclude: ["^/aweme/v1/play/", "douyinvod\\.com"]},
                               commonOptions: {aid: 6383, pageId: 6241}, nocaptchaOptions: {enabled: true},
                               captchaOptions: {ele: "captcha_container", showMode: "mask"}}
            }, {
                verifyCenter: {srcList: CAPTCHA},
                bdms: {srcList: BDMS}
            });
            return pollBdms(win, 20);
        }).then(function (ok) {
            marks.bdms = Date.now() - tStart - marks.sdk;
            if (ok) { return "glue"; }
            /* glue 没把 bdms 装上。先说清楚框里 bdms 那个脚本到底有没有被请求过、多大、
             * 用了多久 —— 分开「glue 没去拉」「拉失败了」「拉到了没执行」—— 再由我们自己
             * 加载它、用同一份配置 init。 */
            Log.report("bridge", "glue 20 秒没装上 bdms，" + describeBdms(win) + "；改为自己按镜像顺序加载");
            var i = 0;
            function tryNext(lastErr) {
                if (typeof win.bdms !== "undefined") { win.bdms.init(bdmsConf); return "自己加载（第 " + i + " 台镜像）"; }
                if (i >= BDMS.length) { throw new Error("三台 bdms 镜像都加载不了（最近：" + (lastErr ? lastErr.message : "脚本执行后没有 window.bdms") + "）"); }
                var src = BDMS[i++];
                return loadScriptIn(win, src).then(function () { return tryNext(null); }, tryNext);
            }
            return tryNext(null);
        });
    }

    function pollBdms(win, seconds) {
        var tries = 0;
        function poll() {
            if (typeof win.bdms !== "undefined") { return Promise.resolve(true); }
            if (tries++ > seconds * 2) { return Promise.resolve(false); }
            return wait(500).then(poll);
        }
        return poll();
    }

    function describeBdms(win) {
        var parts = [];
        try {
            var es = win.performance.getEntriesByType("resource");
            for (var i = 0; i < es.length; i++) {
                if (/bdms|verifycenter|captcha/i.test(es[i].name)) {
                    parts.push(es[i].name.split("/").slice(2, 3)[0] + "/…/" + es[i].name.split("/").pop() +
                               " " + Math.round(es[i].duration) + "ms " + (es[i].transferSize || es[i].encodedBodySize || 0) + "B");
                }
            }
        } catch (e) { parts.push("读不到资源记录：" + e.message); }
        var tags = [];
        try {
            var ss = win.document.getElementsByTagName("script");
            for (var j = 0; j < ss.length; j++) { tags.push(String(ss[j].src).split("/").pop() || "(内联)"); }
        } catch (e) {}
        return "资源记录[" + (parts.join(" ; ") || "没有 bdms/验证码相关请求") + "] 框里的脚本标签[" + tags.join(",") + "]";
    }

    function init() {
        var t0 = Date.now();
        marks = {};
        return Promise.all([ttwid().then(function () { marks.ttwid = Date.now() - t0; }),
                            openFrame().then(function (f) { marks.frame = Date.now() - t0; return f; })]).then(function (r) {
            var win = r[1].contentWindow;
            try { void win.location.href; } catch (e) {
                throw new Error("框不可访问（" + e.name + "）—— 这台机器的 widget 不允许跨域 iframe 脚本");
            }
            /* 框加载完了不等于在 douyin.com 上：连不上时它落在 Chrome 的断网页（chromewebdata）上，onload 照样来，SDK 照样装得上（它们在别的主机上），
             * 原来就报「就绪」，之后每个接口几百毫秒「连接失败」（2026-12-06 sfj8pmjr、12-09 zzxgjkhv）。这算框没加载上。 */
            var host = frameHost();
            if (!/(^|\.)douyin\.com$/.test(host)) {
                var code = netErrorCode(win);
                throw new Error("框没加载上 www.douyin.com（落在 " + host + (code ? "，" + code : "") + "）");
            }
            return installSdk(win);
        }).then(function (how) {
            Log.report("bridge", "就绪 " + (Date.now() - t0) + "ms（框 " + marks.frame + " ttwid " + marks.ttwid +
                       " 三个 SDK 并行 " + marks.sdk + " glue 装 bdms " + marks.bdms + "；bdms 由 " + how + "），框在 " + frameHost());
        });
    }

    function ready() {
        if (!readyPromise) {
            readyPromise = init().catch(function (e) { readyPromise = null; throw e; });
        }
        return readyPromise;
    }

    /* 落在 Chrome 断网页（chrome-error://chromewebdata/）上时，那一页自己写着是哪种网络错误（2026-12-20）：伊朗那台 5 秒就落上去
     * （像被拦），俄罗斯那台先吊 15 秒才落上去（像超时），日志里分不出 DNS、连接被重置还是超时。错误页把它放在 loadTimeData 里，
     * 正文（含内联脚本）里也有；读不到就是空串。 */
    function netErrorCode(win) {
        try {
            var d = win.loadTimeData && win.loadTimeData.data_;
            if (d && /^(net::)?ERR_[A-Z0-9_]+$/.test(String(d.errorCode || ""))) { return String(d.errorCode).replace(/^net::/, ""); }
        } catch (e) {}
        try {
            var el = win.document && (win.document.body || win.document.documentElement);
            var m = el && /\b(ERR_[A-Z0-9_]{3,})\b/.exec(el.textContent || "");
            if (m) { return m[1]; }
        } catch (e) {}
        return "";
    }

    /* 框实际在哪个主机上。接口请求是在框里按相对路径发的，框要是被重定向走了，请求就发到了别处。2026-10-22 一台别人的电视：
     * 签名桥就绪、框里一个 cookie 都没有、所有接口「连接失败」，日志分不出是网络拦了还是框不在 douyin.com 上。 */
    function frameHost() {
        try { return frame.contentWindow.location.host || "空"; } catch (e) { return "读不到（" + e.name + "）"; }
    }

    /* 拆掉重建。签名 SDK 的状态、框里的 cookie 视图都跟着重来 —— 连续几次拿到
     * blocked/空正文时用；一次失败不值得，可能只是那一次被风控抽中。 */
    function reset() {
        readyPromise = null;
        failures = 0;
        var stale = inflight;
        inflight = [];
        if (stale.length) { Log.report("bridge", "重建时还有 " + stale.length + " 个请求在途，拒掉（GET 在新框上再发一次）"); }
        stale.forEach(function (x) { var e = new Error("签名桥重建了"); e.rebuilt = true; x.bad(e); });
        return ready();
    }

    /* Argus 拦下时，签名 SDK 实际给这个请求加了哪些参数、框里 UIFID_TEMP 在不在、和加上的 uifid 是不是同一个（只说是不是，不报值）。
     * 分得开「SDK 在这个引擎上没加 uifid」和「加了、服务器还是不认」：2026-10-28 一台 Tizen 5.0 上 UIFID_TEMP 就在 jar 里，
     * 作者主页、选集照样 403 Uifid Not Found */
    /* SDK 往地址里加了哪些参数：最终地址里**不是我们放的**那些（按出现的顺序；我们放过的同名参数又出现一次也算它加的），只要名字。
     * 原来只认一张白名单（a_bogus、msToken、uifid、verifyFp、fp），SDK 最后一层接在 a_bogus 后面的 timestamp、x-secsdk-web-signature
     * 加没加，日志里看不出来 —— 2026-12-19 那份 5.5 的日志只能靠服务器回的「Signature Not Found」去猜（2026-12-20 改）。 */
    function addedParams(x) {
        var ours = x.__dyOurs || {}, used = {}, added = [], uifid = null;
        try {
            (String(x.responseURL || "").split("?")[1] || "").split("&").forEach(function (kv) {
                if (!kv) { return; }
                var k = decodeURIComponent(kv.split("=")[0]);
                if (k === "uifid" && uifid === null) { uifid = decodeURIComponent(kv.slice(k.length + 1)); }
                if (ours.hasOwnProperty(k) && !used[k]) { used[k] = true; return; }
                added.push(k);
            });
        } catch (e) {}
        return {added: added, uifid: uifid};
    }
    function signedWith(x) {
        var a = addedParams(x), uifid = a.uifid;
        var cookie = frame ? uifidCookie(frame.contentWindow) || null : null;
        return "加上的参数[" + (a.added.join(",") || "无") + "] UIFID_TEMP " + (cookie === null ? "不在" : "在") +
               (uifid !== null && cookie !== null ? "，和 uifid " + (uifid === cookie ? "一样" : "不一样") : "") + (x.__dyPre ? "，uifid 是自己带的（签名前）" : "");
    }
    var lastX = null;         // 最近一个回来的请求（自测 --globalthis 读它加了哪些参数）
    /* 作品列表、选集自己带 uifid（2026-12-13）。诊断日志：Tizen 5.5（Chromium 69）上签名 SDK 不加 uifid（[verifyFp,fp,(msToken,)a_bogus]，
     * 403 Uifid Not Found），UIFID_TEMP 却在框里；Tizen 6.5 上 SDK 加了、放行。桌面测试台对着真服务器（spike/desktop-harness/uifid-probe.mjs）：
     * SDK 最后一层在 a_bogus 后面接 `uifid,timestamp,x-secsdk-web-signature`，这个签名连 uifid 一起签 —— 所以在 SDK 底下改地址都不行
     * （a_bogus 后面补 uifid → Signature Not Found；原样拿掉再放回 → Sign Invalid）。把框里的 document.cookie 换成看不见 UIFID_TEMP 的
     * （装成 5.5：SDK 不加 uifid，也不加 timestamp 和那个签名，Uifid Not Found），再由我们在**签名之前**把 uifid=UIFID_TEMP 放进参数里：
     * SDK 照样加上 timestamp 和签名，放行（18 条）；桌面照常的环境里先带上也放行，SDK 不重复加。
     * 做法：作品列表、选集被拦成 Uifid Not Found、框里又有 UIFID_TEMP 时，学到「这台电视要自己带」（记 30 天），当场带上再发一次；之后都带。
     * 「被 Argus 拦下 / 放行了」那行带「自己带了 uifid」，下一份日志就分得开。
     * **5.5 上不够（2026-12-19，avvvfaky）**：学到了、带上了，服务器回 Signature Not Found —— 5.5 上那一层根本没跑（见 fixGlobalThis：secsdk
     * 在 Chromium 69 上半路抛错），「藏 UIFID_TEMP」只是碰巧装出了同一个样子。补上 globalThis 之后 SDK 自己会加；这里留着不碍事（桌面上先带上
     * 也放行、SDK 不重复加），已经学到的电视 30 天后自己忘掉。 */
    var UIFID_PATHS = /\/aweme\/v\d\/web\/(aweme\/post|mix\/aweme)\//;
    var UIFID_KEY = "dy.uifidpre", UIFID_DAYS = 30;
    var uifidMode = "";       // 自测 / 测试台：""（学到了才带）、"pre"（总是带）、"off"（从不带）
    var uifidPre = false;
    try {
        var up = JSON.parse(localStorage.getItem(UIFID_KEY) || "null");
        if (up && Date.now() - up.at < UIFID_DAYS * 86400000) { uifidPre = true; } else if (up) { localStorage.removeItem(UIFID_KEY); }
    } catch (e) {}
    function uifidCookie(win) {
        try {
            /* 走 Document.prototype 上原本的 getter：测试台装 5.5 时把框里的 document.cookie 换成了 SDK 看不见 UIFID_TEMP 的 */
            var g = win.Document && Object.getOwnPropertyDescriptor(win.Document.prototype, "cookie");
            var cs = (g && g.get ? g.get.call(win.document) : win.document.cookie).split(";");
            for (var i = 0; i < cs.length; i++) {
                var p = cs[i].trim().split("=");
                if (p[0] === "UIFID_TEMP") { return p.slice(1).join("="); }
            }
        } catch (e) {}
        return "";
    }
    function wantUifid(path) { return UIFID_PATHS.test(path) && (uifidMode === "pre" || uifidMode === "" && uifidPre); }

    /* 放行了也报一次（每个接口每次运行一次，2026-11-25）：两台没登录的 Tizen 5.5 作品列表次次 Argus 403，签名 SDK 加的是
     * [verifyFp,fp,(msToken,)a_bogus]、没有 uifid，UIFID_TEMP 在 jar 里；一台没登录的 Tizen 6.0 拿到了。有了放行那一侧加了什么，
     * 两边才对得上。推荐流不查 uifid，一起报：看这个引擎上的 SDK 到底加不加 uifid。 */
    var SIGN_WATCH = /^\/aweme\/v\d\/web\/(aweme\/post|mix\/aweme|tab\/feed)\/$/, signTold = {};

    /* quiet：上报一类的请求（播放一次、观看历史）。aweme/stats 正常就回 200 + 空正文（2026-09-30，页面在 douyin.com 上、
     * cookie 齐全的测试台里也一样），空正文算成功；失败也不计入「连续 3 次失败就重建框」—— 为了一个上报拆掉签名桥不值。 */
    function request(method, path, params, body, quiet, again) {
        var entry = null;
        return ready().then(function () {
            /* 外面再包一层 15 秒：2026-10-18 v1 的评论回复接口回 200 + 空正文 + bdturing-verify 头（人机验证），官网的验证 SDK
             * 收到它就把请求扣住、等验证码 —— 验证码弹在看不见的框里，onload、ontimeout、onerror 一个都不来，Promise 永远悬着
             * （电视上 --probe 和桌面测试台都是这样，见 comments.js）。悬着的请求在界面上就是「一直转圈」。 */
            return withTimeout(new Promise(function (ok, bad) {
                entry = { bad: bad };
                inflight.push(entry);
                var win = frame.contentWindow;
                var all = {};
                var k;
                for (k in COMMON) { if (COMMON.hasOwnProperty(k)) { all[k] = COMMON[k]; } }
                for (k in params) { if (params.hasOwnProperty(k)) { all[k] = params[k]; } }
                var pre = wantUifid(path) ? uifidCookie(win) : "";
                if (pre) { all.uifid = pre; }
                var x = new win.XMLHttpRequest();
                if (pre) { x.__dyPre = true; }
                x.__dyOurs = all;
                x.open(method, path + "?" + qs(all));
                x.timeout = 12000;
                if (method === "POST") { x.setRequestHeader("content-type", "application/x-www-form-urlencoded"); }
                x.onload = function () {
                    var t = x.responseText || "";
                    lastX = x;
                    /* 正文开头一起报：作品列表在签名不对时回 403「Blocked by ArgusSecurityPlugin Sign Invalid」。 */
                    if (x.status !== 200) {
                        if (/ArgusSecurityPlugin/.test(t)) { Log.report("bridge", "被 Argus 拦下（" + path.replace(/^\/aweme\/v\d\/web\//, "") + "）：" + signedWith(x)); }
                        if (/Uifid Not Found/.test(t) && !pre && !uifidPre && uifidMode === "" && UIFID_PATHS.test(path) && uifidCookie(win)) {
                            uifidPre = true;
                            try { localStorage.setItem(UIFID_KEY, JSON.stringify({at: Date.now()})); } catch (e) {}
                            Log.report("bridge", "签名 SDK 在这个引擎上不加 uifid、UIFID_TEMP 在框里：以后作品列表、选集签名前自己带上（记 " + UIFID_DAYS + " 天），这一次带上再发");
                            var e403 = new Error("带上 uifid 再发");
                            e403.uifidRetry = true;
                            bad(e403);
                            return;
                        }
                        bad(new Error("HTTP " + x.status + (t ? " " + t.slice(0, 50) : "")));
                        return;
                    }
                    /* 这两种都是 200：「blocked」是签名/环境没过，空正文是缺 cookie 一类 ——
                     * 桌面实测里这两个一直是分开的两种失败，分开报。 */
                    if (t === "blocked") { bad(new Error("blocked")); return; }
                    if (!t) { if (quiet) { ok({}); } else { bad(new Error("空正文")); } return; }
                    if (SIGN_WATCH.test(path) && !signTold[path]) {
                        signTold[path] = true;
                        Log.report("bridge", "放行了（" + path.replace(/^\/aweme\/v\d\/web\//, "") + "）：" + signedWith(x));
                    }
                    try { ok(JSON.parse(t)); } catch (e) { bad(new Error("不是 JSON：" + t.slice(0, 30))); }
                };
                x.ontimeout = function () { bad(new Error("12 秒无响应")); };
                /* 多久失败的能分开原因：几百毫秒就失败多半是被拦（DNS、过滤、TLS），上万毫秒是连不上 */
                x.onerror = function () {
                    Log.report("bridge", "连接失败：" + path.replace(/^\/aweme\/v\d\/web\//, "") + " " + (Date.now() - sent) + "ms，框在 " + frameHost());
                    bad(new Error("连接失败"));
                };
                var sent = Date.now();
                x.send(method === "POST" ? (body || "") : null);
            }), 15000, path.replace(/^\/aweme\/v\d\/web\//, ""));
        }).then(function (j) { drop(entry); if (!quiet) { failures = 0; } return j; }, function (e) {
            drop(entry);
            if (e.uifidRetry) { return request(method, path, params, body, quiet, true); }
            if (e.rebuilt) {
                /* 写请求不重发：旧框里那一下可能已经到了服务器 */
                if (method === "GET" && !again) { return request(method, path, params, body, quiet, true); }
                throw e;
            }
            if (quiet || argus(e)) { throw e; }
            failures++;
            if (failures >= 3) {
                Log.report("bridge", "连续 " + failures + " 次失败（最近：" + e.message + "），重建框和签名 SDK");
                reset().catch(function (err) { Log.report("bridge", "重建失败：" + err.message); });
            }
            throw e;
        });
    }

    /* 在框里（www.douyin.com 源上）发一个不走签名参数的普通请求 —— 登出这类不在
     * /aweme/ 下的接口用。 */
    function plain(url) {
        return ready().then(function () {
            return new Promise(function (ok) {
                var x = new frame.contentWindow.XMLHttpRequest();
                x.open("GET", url);
                x.timeout = 8000;
                x.onloadend = function () { ok(x.status); };
                x.send();
            });
        });
    }

    return {
        ready: ready,
        reset: reset,
        get: function (path, params) { return request("GET", path, params); },
        post: function (path, params, body) { return request("POST", path, params, body); },
        report: function (path, body) { return request("POST", path, {}, body, true); },
        plain: plain,
        /* 测试台、自测：作品列表、选集带不带 uifid（""：学到了才带；"pre"：总是带；"off"：从不带） */
        stUifid: function (mode) {
            if (mode === "forget") { uifidPre = false; try { localStorage.removeItem(UIFID_KEY); } catch (e) {} return; }
            uifidMode = mode || "";
        },
        uifidLearnt: function () { return uifidPre; },
        /* 自测 --globalthis：框里的 globalThis 先删掉再装 SDK（""：不动；"bare"：删了不补，装成 Tizen 5.5；"poly"：删了照常补）。下一次建框生效。 */
        stGlobalThis: function (mode) { gtMode = mode || ""; },
        /* 自测 --lateuid：签名后面补一个 uid（""：不补；"bare"：补了不去掉；"fix"：补了照常去掉）。马上生效。 */
        stLateUid: function (mode) { lateMode = mode || ""; },
        /* 最近一个回来的请求，SDK 往地址里加了哪些参数（名字）。 */
        lastAdded: function () { return lastX ? addedParams(lastX).added : []; },
        NET_RE: NET_RE,
        /* 框（www.douyin.com 源）里脚本看得见的 cookie 的名字 —— 只要名字，不碰值。 */
        cookieNames: function () {
            try {
                return frame.contentDocument.cookie.split(";").map(function (c) { return c.split("=")[0].trim(); }).filter(function (n) { return n; });
            } catch (e) { return []; }
        }
    };
})();
