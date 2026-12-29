/* 扫码登录：让官网自己的登录页替我们登录。
 *
 * 登录接口（login.douyin.com/passport/web/get_qrcode 等）除了 a_bogus 还要登录 SDK 自己算的
 * sign / qs / p_* 和一段服务器下发的 challenge 脚本；不带就回 4031「存在安全风险，已阻止」。
 * 这些都打包在官网主程序里，自己复现不现实。而官网的页面大多不许嵌入（主站 SPA 带
 * X-Frame-Options: DENY + frame-ancestors 白名单；sso.douyin.com/login/ 已弃用，无条件跳回
 * 主站）。**唯一能嵌入的是 www.douyin.com/login_page**（2026-09-29 模拟电视实测：没有 XFO，
 * 框里的官网代码自己调 get_qrcode 成功，二维码是一张 data: PNG）。
 *
 * 所以：隐藏框开 login_page，service 指向 robots.txt —— 扫码确认后它跳到 service，而主站
 * 页面会被拦，robots.txt 不会。我们只把框里的二维码图片搬到电视上放大，读面板文字告诉
 * 观众进展。出码、签名、轮询、种会话 cookie 全是官网自己的代码做的。
 * 框用 sandbox 挡住它改顶层页面（官网页面在框里可能想把整个 App 跳走）。
 *
 * 扫了码之后（2026-12-27，douyin-tizen#2：Tizen 10「手机扫完就没了」，电视一条日志也没传）：两次成功的登录（11-26、10-31）
 * 从出码到落到 robots.txt，页面文字和二维码那块一个字都没变 —— 「已扫码」这一步读文字读不出来。所以另外看框里的请求
 * （Resource Timing，只看不碰：不挂钩官网的 XHR，字节的安全 SDK 查得出被改过的原生函数）：官网每一两秒问一次
 * check_qrconnect，同源，回答的长度读得到 —— 「new」和「scanned」长度不一样。扫了码之后卡住的几种样子各传一次诊断日志：
 * 2 分钟没登上、官网不再问了框也没跳、框跳到别处、官网换了一张新码、页面上多出风控 / 验证 / 失败这类话。
 * 卡住时先问一次登录态（app.js 收到 maybe）：也许已经登上了，只是框没跳到 robots.txt。
 */
var Login = (function () {
    "use strict";

    var SERVICE = "https://www.douyin.com/robots.txt";
    var URL_ = "https://www.douyin.com/login_page?service=" + encodeURIComponent(SERVICE);
    var STALL_MS = 120000;     // 扫了码之后这么久还没登上
    var QUIET_MS = 30000;      // 官网这么久没再问 check_qrconnect（桌面一两秒一次，Tizen 9 电视上约 9.5 秒一次）
    var AWAY_MS = 10000;       // 扫了码之后框离开登录页（又不是 robots.txt）这么久
    var STATIC = /\.(js|css|png|jpe?g|svg|woff2?|webp|avif|gif|ico)$/;

    var frame = null;
    var timer = 0;
    var cb = null;
    var told = {};             // 哪几种卡住已经传过日志：这次运行里每种只传一次（卡住了会换码重来，别每一轮都传）
    var lastQr = "", lastText = "", lastBody = "", lastHref = "", t0 = 0, refreshedAt = 0, done = false;
    var panel = null;          // 二维码往上四层的容器：状态提示（已扫码、已失效）出现在这里
    var base = null;           // 二维码出来那一刻整页文字里的词；之后多出来的词才是官网新说的话
    var qrAt = 0, qrShown = false, qrMissing = 0;
    var scannedAt = 0, awaySince = 0, stallAsked = false;
    var asking = false, lastTickAt = 0;        // 已经请 app.js 问登录态、问完就换码：这一页不再管
    var net = null;            // 框里这一页的请求（见 watchNet）

    function secs(at) { return Math.round((Date.now() - at) / 1000); }

    function stop() {
        clearInterval(timer);
        timer = 0;
        if (frame && frame.parentNode) { frame.parentNode.removeChild(frame); }
        frame = null;
    }

    /* 卡住了。maybe = 先让 app.js 问登录态（也许已经登上了），没登上它再传日志、restart 就换一张码；否则这里直接传。
     * 日志每种只传一次（told），该做的照做。 */
    function stuck(kind, what, maybe, restart) {
        if (done || asking) { return; }
        var first = !told[kind];
        told[kind] = true;
        Log.report("login", "卡住了：" + what);
        if (maybe) {
            if (restart) { asking = true; }
            cb({phase: "maybe", why: what, restart: !!restart, report: first});
            return;
        }
        if (first) { Diag.incident("扫码登录：" + what); }
    }

    function onScanned(how) {
        if (scannedAt) { return; }
        scannedAt = Date.now();
        Log.report("login", "像是扫了码（" + how + "，二维码出来 " + secs(qrAt) + " 秒后）");
        cb({phase: "status", msg: "已扫码，请在手机上点「确认登录」"});
    }

    /* 框里的请求，只读 Resource Timing（PerformanceObserver 只交新来的；每次 getEntriesByType 要把攒下的几千条全抄一遍，老电视上是白造垃圾）。
     * check_qrconnect 数次数、记回答长度：头一个长度连着出现两次算「new」，换成另一个长度也连着两次就是扫了码（偶尔一次 502 不算）。
     * 出码之后头一回见到的其他请求各记一行（只到路径）—— 扫了码之后官网去了哪儿，日志里看得见。 */
    function watchNet(w, d) {
        if (!net || net.doc !== d) {
            if (net && net.ob) { try { net.ob.disconnect(); } catch (e) {} }
            net = {doc: d, ob: null, q: [], seen: 0, paths: {}, logged: 0, polls: 0, lastPollAt: 0, prev: -1, size: -1, odd: -1, oddN: 0, changed: false, quiet: false, codes: {}, sizeless: false};
            var q = net.q;
            try {
                net.ob = new w.PerformanceObserver(function (list) {
                    var a = list.getEntries();
                    for (var i = 0; i < a.length; i++) { q.push(entry(a[i])); }
                });
                net.ob.observe({entryTypes: ["resource"]});
            } catch (e) { net.ob = null; }
        }
        var es;
        if (!net.ob) {
            /* 没有 PerformanceObserver 的引擎：照老办法每次取全部，只看没看过的那几条。 */
            try { es = w.performance.getEntriesByType("resource"); } catch (e) { return; }
            if (es.length < net.seen) { net.seen = 0; }
            es = es.slice(net.seen);
            net.seen += es.length;
            es = es.map(entry);
        } else {
            es = net.q.splice(0, net.q.length);
        }
        for (var i = 0; i < es.length; i++) {
            var e = es[i];
            var path = String(e.name).split("?")[0].split("#")[0].replace(/^https?:\/\//, "");
            if (/check_qrconnect/.test(path)) { poll(e.size, e.status); continue; }
            if (/get_qrcode/.test(path)) { newCode(); }
            if (net.paths[path]) { continue; }
            net.paths[path] = true;
            if (!qrAt || STATIC.test(path) || net.logged >= 30) { continue; }
            net.logged++;
            Log.report("login", "框里头一回的请求：" + path.slice(0, 100) + "（" + e.type + "，二维码出来 " + secs(qrAt) + " 秒后）");
        }
    }

    /* 长度：框能被我们读、又不是靠关掉 web security 读的引擎才给（桌面 Chrome 加了 --disable-web-security 一律是 0）；
     * 状态码：Chromium 109 起才有（Tizen 9 起），不受那个限制。两样都拿不到就是 0。 */
    function entry(e) { return {name: e.name, size: e.decodedBodySize || 0, status: e.responseStatus || 0, type: e.initiatorType}; }

    function poll(n, status) {
        net.polls++;
        net.lastPollAt = Date.now();
        net.quiet = false;
        if (status && status !== 200 && !net.codes[status]) {
            net.codes[status] = true;
            Log.report("login", "check_qrconnect 回了 HTTP " + status + "（第 " + net.polls + " 次问）");
        }
        if (status && status !== 200) { return; }           // 502 之类的长度不算
        if (!n) {                                           // 拿不到长度：不判，说一次
            if (!net.sizeless) { net.sizeless = true; Log.report("login", "check_qrconnect 的回答长度读不到（问了 " + net.polls + " 次）"); }
            return;
        }
        if (net.size < 0) {
            if (n === net.prev) { net.size = n; Log.report("login", "check_qrconnect 回答 " + n + " 字节（第 " + net.polls + " 次问）"); }
            net.prev = n;
            return;
        }
        if (n === net.size) { net.oddN = 0; return; }
        net.changed = true;
        if (n !== net.odd) { net.odd = n; net.oddN = 0; }
        net.oddN++;
        if (net.oddN === 1) { Log.report("login", "check_qrconnect 回答 " + net.size + " → " + n + " 字节（第 " + net.polls + " 次问，二维码出来 " + secs(qrAt) + " 秒后）"); }
        if (net.oddN === 2 && !/过期/.test(kinds(lastText))) { onScanned("check_qrconnect 的回答变了"); }
    }

    /* 官网又要了一张码（过期了自己换、或者点了刷新）：回答长度重新认；扫过的那张没登上。 */
    function newCode() {
        if (!net) { return; }
        net.size = -1; net.prev = -1; net.odd = -1; net.oddN = 0; net.changed = false;
        if (scannedAt) {
            stuck("newcode", "扫了码 " + secs(scannedAt) + " 秒后官网换了一张新码，没登上");
            scannedAt = 0; stallAsked = false;
        }
    }

    function words(text) {
        var o = {}, w = text.split(" ");
        for (var i = 0; i < w.length; i++) { if (w[i]) { o[w[i]] = true; } }
        return o;
    }
    /* 整页文字里比二维码出来那一刻多出来的词：官网新说的话（风控、验证、扫码成功……），开头那些固定的字不算。 */
    function fresh(text) {
        if (!base) { return ""; }
        var w = text.split(" "), out = [], had = {};
        for (var i = 0; i < w.length; i++) { if (w[i] && !base[w[i]] && !had[w[i]]) { had[w[i]] = true; out.push(w[i]); } }
        return out.join(" ");
    }

    function tick() {
        var d, w, href;
        /* 电视把 App 挂起过（我们的 0.8 秒一跳隔了好几秒）：官网那边的计时器也停过，别当它不问了。 */
        if (Date.now() - lastTickAt > 5000 && net) { net.lastPollAt = Date.now(); }
        lastTickAt = Date.now();
        try { d = frame.contentDocument; w = frame.contentWindow; href = w.location.href; } catch (e) {
            cb({phase: "error", msg: "登录页不可访问（" + e.name + "）"});
            stop();
            return;
        }
        if (!d || asking) { return; }
        /* 确认之后官网把框跳到 service。到了 robots.txt 就说明会话 cookie 已经种下了。 */
        if (href.indexOf("/robots.txt") >= 0) {
            if (!done) {
                done = true;
                Log.report("login", "框落到 robots.txt，用时 " + secs(t0) + " 秒" + (scannedAt ? "（像是扫了码之后 " + secs(scannedAt) + " 秒）" : ""));
                stop();
                cb({phase: "done"});
            }
            return;
        }
        var where = href.split("?")[0].split("#")[0];
        if (where !== lastHref) { lastHref = where; Log.report("login", "框在 " + where.replace(/^https?:\/\//, "")); }
        var onPage = href.indexOf("/login_page") >= 0;
        /* 出码之后框离开了登录页（又不是 robots.txt）：登录页是单页应用，断网时框不会自己跳，会跳的只有确认之后官网的跳转 ——
         * 落到错误页（多半是要去的页面不许嵌入）马上问登录态，别的页面等 10 秒（也许是跳转半路）。以前落到错误页一律当断网重开，
         * 要是其实已经确认了，电视上就是扫完没反应、换了张码。不看扫没扫码：回答长度读不到的电视上也认得出来。 */
        if (qrAt && !onPage && href !== "about:blank") {
            if (!awaySince) { awaySince = Date.now(); }
            if (href.indexOf("chrome-error") === 0 || Date.now() - awaySince > AWAY_MS) {
                stuck("away", "出码之后框跳到了 " + where.replace(/^https?:\/\//, "").slice(0, 60), true, true);
            }
            return;
        }
        awaySince = 0;
        if (href.indexOf("chrome-error") === 0 || href === "about:blank" && Date.now() - t0 > 15000) {
            Log.report("login", "登录页落到 " + href.slice(0, 40) + "，重开");
            open();
            return;
        }
        if (onPage) { watchNet(w, d); }
        var imgs = d.querySelectorAll("img[src^=\"data:image\"]");
        var qr = null;
        for (var i = 0; i < imgs.length; i++) {
            var r = imgs[i].getBoundingClientRect();
            if (r.width >= 100 && Math.abs(r.width - r.height) < 10) { qr = imgs[i]; }
        }
        var body = d.body ? d.body.innerText.replace(/\s+/g, " ") : "";
        if (qr && (qr.src !== lastQr || !qrShown)) {
            if (qr.src !== lastQr && scannedAt) { stuck("newcode", "扫了码 " + secs(scannedAt) + " 秒后官网换了一张新码，没登上"); scannedAt = 0; stallAsked = false; }
            lastQr = qr.src;
            qrShown = true;
            if (!base) { base = words(body); }
            qrAt = Date.now();
            Log.report("login", "二维码到了（" + secs(t0) + " 秒）");
            cb({phase: "qr", src: qr.src});
        }
        /* 框里的二维码没了（连着三次没找到）：电视上也收起来，不留一张扫了也没用的码。 */
        if (qr) { qrMissing = 0; } else if (qrShown && ++qrMissing >= 3) {
            qrShown = false;
            Log.report("login", "框里的二维码不见了（出来 " + secs(qrAt) + " 秒后）");
            cb({phase: "noqr", msg: fresh(body).slice(0, 80)});
        }
        if (qr) { panel = qr; for (var k = 0; k < 4 && panel.parentElement; k++) { panel = panel.parentElement; } }
        /* 整页正文只记日志 —— 里面本来就有「验证码登录」「获取验证码」，拿它匹配「验证」会误报。
         * 多出来的词另算：出了风控、验证、失败这类话，原样给观众看，让他们在手机上照做（这些我们处理不了）。 */
        if (body !== lastBody) {
            lastBody = body;
            var extra = fresh(body);
            Log.report("login", "整页文字：" + Diag.priv(body.slice(0, 140)) + "（" + kinds(body) + "）" +   // 扫码之后这页上可能有昵称
                       (extra ? " | 多出来的：" + Diag.priv(extra.slice(0, 80)) + "（" + kinds(extra) + "）" : ""));
            var bad = trouble(extra);
            if (bad) {
                cb({phase: "status", msg: extra.slice(0, 80)});
                stuck("text", "页面上多出" + bad + "这类话");
            } else if (/已扫码|确认/.test(kinds(extra))) {
                onScanned("页面上出了「扫码成功 / 确认」");
            } else if (!base && /身份验证|安全验证|验证身份/.test(body)) {
                cb({phase: "status", msg: body.slice(0, 60)});
            }
        }
        var text = panel && panel.isConnected !== false ? panel.innerText.replace(/\s+/g, " ") : "";
        if (text !== lastText) {
            lastText = text;
            var msg = "";
            if (/失效|过期|刷新/.test(text)) {
                msg = "二维码过期了，正在换一张…";
                clickRefresh(d);
            } else if (/扫码成功|已扫码|确认/.test(text)) {
                msg = "已扫码，请在手机上点「确认登录」";
            }
            Log.report("login", "二维码那块：" + (panel ? kinds(text) : "还没找到二维码") + (msg ? "，提示「" + msg + "」" : ""));
            if (msg) { cb({phase: "status", msg: msg}); }
            if (msg && !/过期/.test(msg)) { onScanned("二维码那块出了「已扫码」"); }
        }
        if (!onPage || !net || !net.polls || net.quiet || Date.now() - net.lastPollAt < QUIET_MS) {
            if (scannedAt && !stallAsked && Date.now() - scannedAt > STALL_MS) { stallAsked = true; stuck("stall", "扫了码 " + Math.round(STALL_MS / 1000) + " 秒还没登上", true); }
            return;
        }
        /* 官网不再问 check_qrconnect 了，框也没跳：这一页已经停了，再扫也不会有反应。先问一次登录态 —— 也许确认了只是跳不出去
         * （回答长度读不到的电视上分不出扫没扫过，一律问）；没登上就换一张码。过期了的等「刷新」。 */
        if (/过期/.test(kinds(lastText))) {
            if (Date.now() - refreshedAt < 30000) { return; }   // 刚点了「刷新」，等新码
            net.quiet = true;
            Log.report("login", "二维码过期了，点「刷新」" + secs(refreshedAt) + " 秒也没出新码，重开登录页");
            open();
            return;
        }
        net.quiet = true;
        Log.report("login", "官网 " + secs(net.lastPollAt) + " 秒没再问 check_qrconnect（问了 " + net.polls + " 次）");
        stuck("quiet", (scannedAt || net.changed ? "扫了码之后" : "") + "官网不再问扫码结果，框也没跳", true, true);
    }

    /* 页面文字落在哪几类、多长（2026-11-25）。原文是私人的（扫码之后可能有昵称），上传时成了「…」：一台 Tizen 5.5 二十分钟换了七张码
     * 也没登上，日志说不出它停在哪一步 —— 没人扫、扫了没确认、确认了卡在登录中、还是要验证。只报类别，不报原文。
     * 「验证码登录」「获取验证码」是登录页上本来就有的字，先拿掉再判「验证」。 */
    function kinds(text) {
        var t = text.replace(/验证码登录|获取验证码/g, ""), out = [];
        if (/扫码成功|已扫码|扫描成功/.test(t)) { out.push("已扫码"); }
        if (/确认/.test(t)) { out.push("确认"); }
        if (/正在登录|登录中/.test(t)) { out.push("登录中"); }
        if (/失效|过期|刷新/.test(t)) { out.push("过期"); }
        if (/验证/.test(t)) { out.push("验证"); }
        if (/短信|手机号/.test(t)) { out.push("短信"); }
        if (/频繁|风险|异常|稍后再试/.test(t)) { out.push("风控"); }
        if (/失败|错误|出错|无法|不支持/.test(t)) { out.push("失败"); }
        if (/取消|拒绝/.test(t)) { out.push("取消"); }
        return "类别 " + (out.join("·") || "其他") + "，" + text.length + " 字";
    }
    /* 多出来的话里有没有我们处理不了、要观众自己看的：返回类别（「验证·风控」），没有就是空。 */
    function trouble(extra) {
        if (!extra) { return ""; }
        var k = kinds(extra).replace(/^类别 /, "").replace(/，\d+ 字$/, "").split("·"), out = [];
        /* 扫了码之后官网那句「在手机上确认」旁边就有一个「取消」按钮：正常的一步，不是卡住（2026-12-28 三台都误报了，一台 8 秒后就登上了） */
        if (k.indexOf("确认") >= 0 && !/已取消|取消了|拒绝/.test(extra)) { k = k.filter(function (x) { return x !== "取消"; }); }
        for (var i = 0; i < k.length; i++) { if (/^(验证|短信|风控|失败|取消)$/.test(k[i])) { out.push(k[i]); } }
        return out.length ? "「" + out.join("·") + "」" : "";
    }

    /* 过期时点框里的「刷新」。找不到就整个重开 —— 但 20 秒内只重开一次，免得循环。 */
    function clickRefresh(d) {
        if (Date.now() - refreshedAt < 20000) { return; }
        refreshedAt = Date.now();
        var all = d.querySelectorAll("*");
        for (var i = all.length - 1; i >= 0; i--) {
            var el = all[i];
            /* 脚本、样式也是没有子元素的「叶子」，里面的字串可能正好有「刷新」（12-27 假登录页上就点到了 script）。 */
            if (el.children.length === 0 && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) && /刷新/.test(el.textContent || "")) {
                try { el.click(); Log.report("login", "点了框里的「刷新」"); return; } catch (e) {}
            }
        }
        Log.report("login", "框里找不到「刷新」，重开登录页");
        open();
    }

    function open() {
        stop();
        lastQr = ""; lastText = ""; lastBody = ""; lastHref = ""; panel = null; done = false;
        if (net && net.ob) { try { net.ob.disconnect(); } catch (e) {} }
        base = null; qrAt = 0; qrShown = false; qrMissing = 0; scannedAt = 0; awaySince = 0; stallAsked = false; asking = false; net = null;
        t0 = Date.now();
        frame = document.createElement("iframe");
        frame.className = "login-frame";
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups");
        frame.src = URL_;
        document.body.appendChild(frame);
        timer = setInterval(tick, 800);
    }

    return {
        /* onState({phase: "qr", src} | {phase: "noqr", msg} | {phase: "status", msg} | {phase: "done"}
         *         | {phase: "maybe", why, restart} | {phase: "error", msg}) */
        start: function (onState) { cb = onState; open(); },
        stop: stop,
        active: function () { return !!frame; }
    };
})();
