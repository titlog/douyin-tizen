/* 视频流：一条只往前长的列表，加一个「现在看到第几条」的指针。每个标签一个实例。
 *
 * 三种流的接口都在 2026-09-29 从官网抓到、在官网页面里用它自己的签名问过：
 *   推荐  GET  /aweme/v1/web/tab/feed/       refresh_index 递增；count 写 10，实际每次只回 2–6 条
 *   精选  POST /aweme/v2/web/module/feed/    module_id=3003101，正文为空也行；每页 20 条，横屏长片居多
 *   关注  GET  /aweme/v1/web/follow/feed/    cursor 翻页；条目包在 data[].aweme 里；未登录没有内容
 *   作者  GET  /aweme/v1/web/aweme/post/     sec_user_id + max_cursor 翻页（作者主页，2026-09-30 在匿名测试台问过）
 * 「我」页的三排和合集（2026-10-18 电视上登录态 --probe 问过，参数照官网前端代码）：
 *   观看历史  GET  /aweme/v1/web/history/read/       max_cursor 翻页（应答里给，毫秒）；每页 20 条，另有 aweme_date（id → 看的时间）
 *   喜欢      GET  /aweme/v1/web/aweme/favorite/     自己的 sec_user_id（profile/self 给）+ max_cursor
 *   收藏      POST /aweme/v1/web/aweme/listcollection/  正文 cursor、count；应答给下一个 cursor
 *   合集      GET  /aweme/v1/web/mix/aweme/          mix_id + cursor（集数偏移：cursor=55 从第 56 集开始，任意值都行），每页 12 集
 * 队列在前方不足 LOOKAHEAD 条时就去补，不等看到最后一条才问 —— 一次往返加签名要一两秒，
 * 等到那时候问就是一两秒黑屏。
 */
var Feed = (function () {
    "use strict";

    var LOOKAHEAD = 4;
    var coverTold = false;
    /* 冷启动的一大半是在等签名桥和第一批推荐（~5 秒）。播放地址不签名，所以把「已取到、
     * 还没看」的条目存下来，下次打开先放它们，签名桥在后台起。存 12 小时 —— 推荐是
     * 几小时前的也无妨，而跳转接口对任何 video_id 都不过期。关注流不存（跟登录的人有关），
     * 登录 / 退出时 clearCache() 全清，免得新账号先放一串上一个人的推荐。 */
    var CACHE_TTL = 12 * 3600 * 1000;
    var CACHE_MAX = 12;
    /* v2（2026-09-30）：条目多了 secUid（作者主页要它）。v1 的条目没有，更新后头几条选不中作者（设备自测抓到的），整个丢掉。
     * v3（2026-10-18）：多了点赞 / 收藏状态和合集（mix）。 */
    function cacheKey(kind) { return "dy.feed." + kind + ".v3"; }
    function loadCache(kind) {
        try {
            localStorage.removeItem("dy.feed." + kind + ".v1");
            localStorage.removeItem("dy.feed." + kind + ".v2");
            var c = JSON.parse(localStorage.getItem(cacheKey(kind)) || "null");
            if (c && c.items && Date.now() - c.at < CACHE_TTL) { return c.items; }
        } catch (e) {}
        return [];
    }
    function saveCache(kind, list) {
        try { localStorage.setItem(cacheKey(kind), JSON.stringify({at: Date.now(), items: list.slice(0, CACHE_MAX)})); } catch (e) {}
    }

    /* 电视上看过的（2026-09-30，推荐里同一条刷到过三次）。原因是我们从来不告诉服务器看过什么 —— 官网一开始放就发
     * aweme/stats（播放一次）和 history/write（观看历史，登录时），见 played()。服务器那边多久生效量不出来，所以本地也记一份：
     * 推荐 / 精选里再出现看过的直接跳过，feed 那行报「看过 N」—— 上报之后这个数降没降，就是服务器认没认的证据。
     * 作者主页、关注不过滤：在那里重看是有意的。localStorage 活得过重装（设备实测）。 */
    var WATCHED_KEY = "dy.watched.v1", WATCHED_MAX = 2000;
    var watched = null;           // id → true
    var watchedList = [];
    function loadWatched() {
        if (watched) { return; }
        watched = {};
        try { watchedList = JSON.parse(localStorage.getItem(WATCHED_KEY) || "[]"); } catch (e) { watchedList = []; }
        for (var i = 0; i < watchedList.length; i++) { watched[watchedList[i]] = true; }
    }
    function markWatched(id) {
        loadWatched();
        if (watched[id]) { return; }
        watched[id] = true;
        watchedList.push(id);
        if (watchedList.length > WATCHED_MAX) { delete watched[watchedList.shift()]; }
        try { localStorage.setItem(WATCHED_KEY, JSON.stringify(watchedList)); } catch (e) {}
    }
    function isWatched(id) { loadWatched(); return !!watched[id]; }

    /* 服务器自己还推不推看过的（2026-09-30 起计）：本地过滤是兜底，也是测量。推荐 / 精选每回一页，按天记下新条目几条、
     * 其中电视上看过的几条，再记每天放了几条。收集器平时不开，所以存在电视上，启动时报一行「看过:」—— 哪天开收集器、
     * 打开一次 App 就读得到这些天的累计。看过的一直是 0，说明服务器自己去重了，本地过滤可以删；不是 0，就是它在兜底。
     * 自测构建不计（它刷得飞快，也不上报）。 */
    var STATS_KEY = "dy.watched.stats.v1", STATS_DAYS = 30;
    function selftest() { return typeof SELFTEST !== "undefined" && !!SELFTEST; }
    function today() {
        var d = new Date(), p = function (n) { return (n < 10 ? "0" : "") + n; };
        return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
    }
    function loadStats() {
        var s = null;
        try { s = JSON.parse(localStorage.getItem(STATS_KEY) || "null"); } catch (e) {}
        return s && s.days ? s : {since: Date.now(), days: {}};
    }
    /* what："played"，或者流的 kind（带 fresh、old 两个数）。 */
    function bump(what, fresh, old) {
        if (selftest()) { return; }
        var s = loadStats(), d = today();
        var day = s.days[d] || (s.days[d] = {p: 0});
        if (what === "played") { day.p++; }
        else { var k = day[what] || (day[what] = [0, 0]); k[0] += fresh; k[1] += old; }
        var keys = Object.keys(s.days).sort();
        while (keys.length > STATS_DAYS) { delete s.days[keys.shift()]; }
        try { localStorage.setItem(STATS_KEY, JSON.stringify(s)); } catch (e) {}
    }
    function watchedReport() {
        var s = loadStats(), keys = Object.keys(s.days).sort();
        var sum = {recommend: [0, 0], jingxuan: [0, 0]}, played = 0, days = [];
        var pct = function (k) { return k[0] + k[1] ? " 条里看过的 " + k[1] + " 条（" + (k[1] * 100 / (k[0] + k[1])).toFixed(1) + "%）" : " 条"; };
        keys.forEach(function (d) {
            var day = s.days[d], r = day.recommend || [0, 0], j = day.jingxuan || [0, 0];
            sum.recommend[0] += r[0]; sum.recommend[1] += r[1];
            sum.jingxuan[0] += j[0]; sum.jingxuan[1] += j[1];
            played += day.p || 0;
            days.push(d.slice(5) + " 放 " + (day.p || 0) + " · 推荐 " + r[1] + "/" + (r[0] + r[1]) + " · 精选 " + j[1] + "/" + (j[0] + j[1]));
        });
        loadWatched();
        var since = new Date(s.since);
        return "自 " + (since.getMonth() + 1) + "-" + since.getDate() + " " + since.toTimeString().slice(0, 5) + " 起放了 " + played + " 条；" +
               "推荐回了 " + (sum.recommend[0] + sum.recommend[1]) + pct(sum.recommend) + "，精选回了 " + (sum.jingxuan[0] + sum.jingxuan[1]) + pct(sum.jingxuan) +
               " | 按天（放了 · 看过的/回的）" + (days.join("，") || "还没有") + " | 本地记着 " + watchedList.length + " 条看过的";
    }

    var reportsTold = 0;
    /* 一条开始放了：照官网的样子告诉服务器（2026-09-30 从官网的 JS 里读出来的）：
     *   POST /aweme/v2/web/aweme/stats/     正文 aweme_type、item_id、source=0、play_delta=1（官网在「videoPlay」时发）
     *   POST /aweme/v1/web/history/write/   正文 aweme_id、author_id（作者 uid）、pre_item_id（上一条）、pre_item_seen（上一条
     *                                       看到 95% 以上为 1）—— 只在登录时发，未登录官网也不发（它会回 8）
     * 自测构建不报也不记：它刷得飞快，几十条「秒划」记进账号的观看历史会带偏推荐。 */
    function played(item, pre) {
        if (selftest() || item.live) { return; }       // 直播间不是作品：没有播放数、观看历史可报
        if (!isWatched(item.id)) { bump("played"); }
        markWatched(item.id);
        var enc = encodeURIComponent;
        /* 两个都回 status_code（电视上 stats 回 0；桌面测试台里 stats 回 200 + 空正文，记成「空」）。
         * 观看历史要等登录态查清楚：启动时第一条视频比它先到，那时 loggedIn() 还是 false（设备上第一版就把第一条漏了）。 */
        var code = function (j) { return j.status_code === undefined ? "空" : j.status_code; };
        var stats = Bridge.report("/aweme/v2/web/aweme/stats/", "aweme_type=" + (item.type || 0) + "&item_id=" + enc(item.id) + "&play_delta=1&source=0");
        var history = Account.whenKnown().then(function () {
            if (!Account.loggedIn()) { return null; }
            return Bridge.report("/aweme/v1/web/history/write/", "aweme_id=" + enc(item.id) + "&author_id=" + enc(item.uid || "") +
                                 "&pre_item_id=" + enc(pre.id || "") + "&pre_item_seen=" + (pre.seen ? 1 : 0));
        });
        Promise.all([stats, history].map(function (p) { return p.then(function (j) { return j ? code(j) : null; }, function (e) { return "错误:" + e.message; }); })).then(function (codes) {
            /* 前三条全报，之后只报出问题的。 */
            var bad = codes[0] !== "空" && codes[0] !== 0 || codes[1] !== null && codes[1] !== 0;
            if (reportsTold < 3 || bad) {
                reportsTold++;
                Log.report("上报", item.id + " stats=" + codes[0] + (codes[1] !== null ? " history/write=" + codes[1] : "（未登录，不写观看历史）") +
                           " | 上一条 " + (pre.id || "无") + " 看完=" + (pre.seen ? 1 : 0));
            }
        });
    }

    function playUrl(uri, ratio) {
        /* 列表里 play_addr.url_list 前两项是 douyinvod.com 直链，从哪儿问都 403；这个跳转
         * 接口不签名、不要 Referer 和 cookie，302 到 zjcdn 返回 206（2026-09-29 实测）。 */
        return "https://www.douyin.com/aweme/v1/play/?video_id=" + encodeURIComponent(uri) + "&ratio=" + (ratio || "1080p") + "&line=0";
    }

    /* 这台电视的 H.264 解码器放得了多高的画面（2026-10-27）。一台 Tizen 6.5 的诊断日志：推荐里竖屏的 1080x1920 一条都没放出来
     * （MSE 元素报错 3，换 src 还是 3 或 4），横屏的照常，同一台电视直播的 1080x1920（H.265）也照常；telegram 那边四台 Tizen 5.5 / 6.0
     * 高于 1088 的 H.264 十四次全失败、不高于的十次全成。抖音的 ratio 按短边给档，竖屏要 540p 才是 540x960。
     * 学法：H.264 流高于 1088、解码失败，而这台电视从没放成过那么高的 —— 记下上限，30 天后作废重测；放成过一次就不再学
     * （参考机第一条竖屏就放成了）。有上限时竖屏片挑流不高于上限的最高一档。
     * **横屏也管宽（2026-12-13）**：y3rrw5dv，一台学到了上限的 Tizen 5.5 上一条 2538x1080 的 H.264 出了画面、播放头 26 秒没走，
     * 整条 5.9MB 都在缓冲里、readyState=3、没有报错（宽过 1920 的 H.264 在 Tizen 9 / 10 上照常放）。上限当成 1920x1088 这个框：
     * 有上限时横屏片挑宽不过 CAP_W 的最高一档；宽的卡在第一帧也能学到上限（player.js 的 wideStuck）。 */
    var CAP_KEY = "dy.h264cap", TALL_OK_KEY = "dy.h264tall", CAP = 1088, CAP_W = 1920, CAP_DAYS = 30;
    /* **放成过多高**（2026-12-30，原来只记「放成过高的」是或否）。QRHP-7G6K（Tizen 6.5）放成过一条 1080x1440，就当它多高都行，从此不再学：
     * 每条 1080x1920 都在 MSE 里元素报错 3，三次之后整场改走 src，连横屏片也跟着放不了（src 129 次失败 26 次，MSE 15 次 1 次）。
     * 现在记放成过的最大高度，比它高的失败照样学。旧版存的 "1" 不知道是多高，当没放成过，放一条就补上。放成过 1920 高的什么都不用学。 */
    var tallH = 0, capH = 0, capF = 0, stSaved, FULL = 1920;      // capF：学到上限那次失败的流有多高，放成过这么高的上限才作废
    function loadCap() {
        capH = capF = 0;
        try {
            tallH = +localStorage.getItem(TALL_OK_KEY) || 0;
            if (!(tallH > CAP)) { tallH = 0; }
            var c = JSON.parse(localStorage.getItem(CAP_KEY) || "null");
            if (c && tallH < (c.f || FULL) && Date.now() - c.at < CAP_DAYS * 86400000) { capH = c.h; capF = c.f || FULL; }
            else if (c) { localStorage.removeItem(CAP_KEY); }
        } catch (e) {}
    }
    loadCap();
    var RATIOS = [1080, 720, 540, 360];
    /* 档按短边给：竖屏 r 档是 r x (r*h/w)，横屏是 (r*w/h) x r；比源小的档给的是源本身。 */
    function ratioFor(it) {
        if (!capH || !it.w || !it.h) { return "1080p"; }
        for (var i = 0; i < RATIOS.length; i++) {
            if (it.h > it.w ? Math.min(RATIOS[i], it.w) * it.h / it.w <= capH : Math.min(RATIOS[i], it.h) * it.w / it.h <= CAP_W) { return RATIOS[i] + "p"; }
        }
        return "360p";
    }

    function first(list) { return list && list.url_list && list.url_list[0] || ""; }

    /* 合集：条目的 mix_info（2026-10-18 电视上 41 条里 8 条带）。statis.current_episode 是这一条是第几集，
     * updated_to_episode 是更新到第几集。 */
    function mixOf(a) {
        var m = a.mix_info;
        if (!m || !m.mix_id) { return null; }
        var s = m.statis || {};
        return {id: m.mix_id, name: m.mix_name || "", ep: s.current_episode || 0, total: s.updated_to_episode || 0,
                desc: m.desc || "", cover: first(m.cover_url)};
    }

    /* 返回 null 表示这条不能放，why 里写原因（用来在日志里说清楚跳过了什么）。 */
    function normalise(a, why) {
        if (!a || !a.aweme_id) { why.push("空"); return null; }
        if (a.is_ads) { why.push("广告"); return null; }
        if (a.images && a.images.length) { why.push("图文"); return null; }
        if (a.cell_room || a.aweme_type === 101) { why.push("直播"); return null; }
        var v = a.video;
        if (!v || !v.play_addr || !v.play_addr.uri) { why.push("无地址"); return null; }
        var au = a.author || {};
        var st = a.statistics || {};
        /* 封面挑比例和视频最接近的那张：cover 几乎全是 4:3（设备实测 20 次里 19 次），从它裁出来
         * 的图和视频首帧对不上，交接那一下像画面抖了。origin_cover 常常是原比例。 */
        var covers = [["cover", v.cover], ["origin_cover", v.origin_cover], ["dynamic_cover", v.dynamic_cover]];
        var want = v.width && v.height ? v.width / v.height : 0;
        var best = null, bestDiff = 9, dims = [];
        for (var c = 0; c < covers.length; c++) {
            var cv = covers[c][1];
            if (!cv || !first(cv)) { continue; }
            var ar = cv.width && cv.height ? cv.width / cv.height : 0;
            dims.push(covers[c][0] + "=" + (cv.width || "?") + "x" + (cv.height || "?"));
            var diff = want && ar ? Math.abs(Math.log(ar / want)) : 5;
            if (diff < bestDiff) { bestDiff = diff; best = covers[c]; }
        }
        if (!coverTold) { coverTold = true; Log.report("feed", "封面字段 " + dims.join(" ") + " | 视频 " + v.width + "x" + v.height + " → 用 " + (best ? best[0] : "无")); }
        return {
            id: a.aweme_id,
            desc: a.desc || "",
            author: au.nickname || "",
            secUid: au.sec_uid || "",     // 作者主页要它；这一版之前存进缓存的条目没有
            uid: au.uid || "",            // 写观看历史（history/write 的 author_id）要它
            type: a.aweme_type || 0,
            avatar: first(au.avatar_thumb),
            thumb: first(v.cover),        // 作者主页网格用：url_list[0] 是官方裁好的 3:4 小图（cropcenter:323:430）
            /* 精选的 16:9 宽卡片用：作者做的横版封面（大字都在这张上，手机上精选的卡片就是它；2026-10-22 之前用的 origin_cover 是视频里抽的一帧，
             * 没有字）。没有横版的退到 thumb（作者封面，4:3）。_big 是 1760×990，电视上解一张就 7MB，一屏二十张不划算，853×480 那张够清楚。 */
            card: first(v.universal_cover_horizontal169) || first(v.universal_cover_horizontal169_big) || "",
            top: !!a.is_top,
            time: a.create_time || 0,     // 发布时间（秒）：日志里报视频有多老（老视频走冷存储），--cold 挑一年以前的
            cover: best ? first(best[1]) : "",
            coverKind: best ? best[0] : "",
            uri: v.play_addr.uri,
            url: playUrl(v.play_addr.uri),
            /* 列表里没给 www.douyin.com 那个跳转地址：要付费 / 看广告解锁的短剧是这样，跳转接口对它们一律 404（2026-12-30） */
            gated: !(v.play_addr.url_list || []).some(function (u) { return /^https?:\/\/www\.douyin\.com\//.test(u); }),
            w: v.width || 0,
            h: v.height || 0,
            dur: v.duration || 0,
            likes: st.digg_count || 0,
            comments: st.comment_count || 0,
            collects: st.collect_count || 0,
            shares: st.share_count || 0,  // 右边那一列的分享数（只显示）；缓存里的旧条目没有，显示「分享」
            digged: !!a.user_digged,      // 登录时：这个账号赞过没有（喜欢列表里的都是 1）
            collected: !!a.collect_stat,
            mix: mixOf(a)
        };
    }

    /* 直播间（2026-10-22 加的直播标签，上下键换直播间）。/webcast/feed/ 的 data[] 每项是 {type: 1, data: 房间}，房间里直接
     * 带着拉流地址：flv_pull_url、hls_pull_url_map 各四档（FULL_HD1 蓝光 1088p、HD1 超清、SD2 高清、SD1 标清），不签名、不认 Referer
     * （和点播的跳转接口一样，开发机 curl 直接取到）。**编码几乎全是 H.265**（live_core_sdk_data 里各档的 VCodec；只有 240p 那一档是
     * H.264，不声明 HEVC 也一样），HLS 是 MPEG-TS 分片、每片 ~3.7 秒。放法交给 Player：直播间走 src（<video> 直接放 m3u8）。
     * 宽高接口没给，按 stream_orientation 猜（1 竖屏手机直播，2 横屏），只用来摆封面。 */
    /* 每一档流的编码、尺寸、地址（2026-11-25，开发机上一次匿名问官网直播首页，20 个直播间）。stream_url.live_core_sdk_data.pull_data.stream_data
     * 是一段 JSON 字符串：data 下每档（origin、uhd、hd、sd、ld、md，还有只有声音的 ao）一个 main，里面有 flv / hls 地址和 sdk_params（又是一段
     * JSON：VCodec "h265"/"h264"、resolution "540x960"、fps）。flv_pull_url 那四个就是其中四档，地址逐字相同（FULL_HD1 = origin 或 uhd，
     * HD1 = hd，SD2 = sd，SD1 = ld）；**md 只在这里有**。那 20 个：origin / uhd / hd / sd / ld 几乎全是 H.265（一个 origin 是 H.264），
     * 竖屏的 hd 720x1280（或 720x1270）、sd 540x960、ld 480x853；**md 全是 H.264**，360x640 或 240x4xx、15fps，FLV 在 https 的另一台主机上
     * （各取了一段开头：md 的视频是 AVC，sd 的是 HEVC；不要 Referer、cookie）。options.qualities 里也有每档的 v_codec（bytevc1 = H.265）和
     * resolution，sdk_params 缺了用它。没有 stream_data 的直播间回空数组，照旧只用 flv。 */
    function liveStreams(su) {
        var out = [], pd = su.live_core_sdk_data && su.live_core_sdk_data.pull_data || {}, data = {}, opts = {};
        try { data = JSON.parse(pd.stream_data || "{}").data || {}; } catch (e) { return out; }
        ((pd.options || {}).qualities || []).forEach(function (q) { if (q && q.sdk_key) { opts[q.sdk_key] = q; } });
        for (var k in data) {
            if (!data.hasOwnProperty(k) || k === "ao") { continue; }
            var m = data[k] && data[k].main || {}, p = {}, o = opts[k] || {};
            if (!m.flv) { continue; }
            try { p = JSON.parse(m.sdk_params || "{}"); } catch (e) {}
            var c = String(p.VCodec || o.v_codec || "");
            var res = /^(\d+)x(\d+)$/.exec(p.resolution || o.resolution || "") || [0, 0, 0];
            out.push({q: k, codec: /265|bytevc1|hevc/i.test(c) ? "h265" : /264|avc/i.test(c) ? "h264" : c || "?",
                      w: +res[1], h: +res[2], fps: Math.round(p.fps || o.fps || 0), flv: m.flv});
        }
        out.sort(function (a, b) { return b.w * b.h - a.w * a.h; });
        return out;
    }
    function normaliseLive(x, why) {
        var r = x && x.data;
        if (!r || !r.id_str) { why.push("空"); return null; }
        var su = r.stream_url || {}, hls = su.hls_pull_url_map || {}, flv = su.flv_pull_url || {}, o = r.owner || {};
        var url = hls.FULL_HD1 || hls.HD1 || hls.SD2 || hls.SD1 || su.hls_pull_url || "";
        if (!url) { why.push("没有 HLS 地址"); return null; }
        var land = su.stream_orientation === 2;
        var users = r.user_count_str || (r.stats && r.stats.user_count_str) || "";
        return {
            id: "room" + r.id_str, room: r.id_str, live: true,
            desc: r.title || "", author: o.nickname || "", secUid: o.sec_uid || "", uid: o.id_str || "",
            avatar: first(o.avatar_thumb), cover: first(r.cover), thumb: first(r.cover), coverKind: "直播封面",
            url: url, flv: flv.FULL_HD1 || flv.HD1 || flv.SD2 || flv.SD1 || "",     // 每个地址带自己的 sign，不能从 HLS 地址改出来（403）
            streams: liveStreams(su),     // 每一档的编码和尺寸：电视解不了 flv 那一档时 Player 从这里挑（只在内存里，直播不缓存）
            w: land ? 1920 : 1080, h: land ? 1080 : 1920, dur: 0, time: r.create_time || 0,
            got: Date.now(),              // 什么时候拿到的：拉流地址带过期时间，放得太晚的整批换掉（app.js 的 liveStale）
            users: users, likes: 0, comments: 0, collects: 0, shares: 0, digged: false, collected: false, mix: null, type: 0, uri: ""
        };
    }
    /* 官网直播首页那一次请求的参数，原样。不照抄的话（action=refresh、is_ssr=false、enter_source 留空……）签名都对，回的是
     * status_code=0 + 空的 data（2026-10-22 全新匿名测试台里逐项比出来的；cookie 一个都不用补）。主站的签名桥直接问
     * www.douyin.com/webcast/feed/ 就行，不用去 live.douyin.com。翻页：上一页 extra.max_time 当 maxtime，每页约一半重复，按房间号去重。 */
    var LIVE_Q = {app_name: "douyin_web", live_id: "1", device_platform: "web", language: "zh-CN", enter_from: "link_share", request_tag_from: "web",
                  need_map: "1", liveid: "1", is_draw: "1", inner_from_drawer: "0", custom_count: "20", action: "load_more", action_type: "loadmore",
                  enter_source: "web_homepage_hot_web_live_card", source_key: "web_homepage_hot_web_live_card", is_ssr: "true"};

    /* 每种流：怎么问下一页、怎么从应答里拿出条目。page 是这个实例自己的翻页状态。 */
    var KINDS = {
        live: {
            name: "直播",
            norm: normaliseLive,
            fetch: function (page) {
                var q = {maxtime: String(page.maxtime || 0)};
                for (var k in LIVE_Q) { if (LIVE_Q.hasOwnProperty(k)) { q[k] = LIVE_Q[k]; } }
                return Bridge.get("/webcast/feed/", q).then(function (j) {
                    var ex = j.extra || {};
                    page.maxtime = ex.max_time || page.maxtime || 0;
                    return {list: Array.isArray(j.data) ? j.data : [], more: ex.has_more !== false, status: j.status_code};
                });
            }
        },
        recommend: {
            name: "推荐",
            cache: true,
            skipWatched: true,
            fetch: function (page) {
                return Bridge.get("/aweme/v1/web/tab/feed/", {
                    count: "10", refresh_index: String(page.n), video_type_select: "1",
                    pull_type: page.n === 1 ? "0" : "2", filterGids: "", tag_id: "", share_aweme_id: "", live_insert_type: ""
                }).then(function (j) { return {list: j.aweme_list || [], more: true}; });
            }
        },
        jingxuan: {
            name: "精选",
            /* 不缓存（2026-10-22 起）：精选成了网格，挑第 10 张看，「只存位置之后的」那条规则就把前 9 张没看过的扔了；重开时网格只剩十几张
             * 旧的、也不去取新的。精选也不是启动的那个标签，缓存原来是为冷启动的。 */
            skipWatched: true,
            fetch: function (page) {
                return Bridge.post("/aweme/v2/web/module/feed/", {
                    module_id: "3003101", count: "20", refresh_index: String(page.n),
                    pull_type: page.n === 1 ? "0" : "2", refer_type: "10", filterGids: "", presented_ids: ""
                }, "").then(function (j) { return {list: j.aweme_list || [], more: j.has_more !== 0}; });
            }
        },
        follow: {
            name: "关注",
            fetch: function (page) {
                return Bridge.get("/aweme/v1/web/follow/feed/", {
                    cursor: String(page.cursor || 0), level: "1", count: "20", pull_type: page.n === 1 ? "0" : "2",
                    aweme_ids: "", room_ids: ""
                }).then(function (j) {
                    page.cursor = j.cursor || 0;
                    var list = [];
                    var data = j.data || [];
                    for (var i = 0; i < data.length; i++) { if (data[i] && data[i].aweme) { list.push(data[i].aweme); } }
                    return {list: list, more: !!j.has_more, status: j.status_code};
                });
            }
        },
        /* 一个作者的全部作品，置顶的排在最前。max_cursor 是上一页最后一条的发布时间 ×1000。
         * **匿名只给第一页**（18–20 条）：第二页不管怎么改参数（need_time_list、from_user_page、自己拿最后一条的
         * create_time 当游标……五种）都只回 {"status_code":0}，没有 aweme_list 也没有 has_more（2026-09-30 测试台，
         * 那个作者官网写着 122 个作品）。记成 gated，界面上提示登录。**登录后能翻**：电视上登录态，第二页回 17 条、
         * 补齐那个作者全部 35 个作品（2026-09-30 设备自测）。
         * 还要 uifid：SDK 从 UIFID_TEMP 这个 cookie 取，它是推荐流应答里服务器种的；没有就 403「Blocked by
         * ArgusSecurityPlugin Uifid Not Found」（推荐流、作者资料不查它）。电视上存得下（设备上框里看得见它）。 */
        author: {
            name: "作者",
            fetch: function (page, opts) {
                return Bridge.get("/aweme/v1/web/aweme/post/", {
                    sec_user_id: opts.secUid, max_cursor: String(page.cursor || 0), locate_query: "false",
                    show_live_replay_strategy: "1", need_time_list: page.n === 1 ? "1" : "0", time_list_query: "0",
                    whale_cut_token: "", cut_version: "1", count: "18", publish_video_strategy_type: "2"
                }).then(function (j) {
                    page.cursor = j.max_cursor || 0;
                    if (!j.aweme_list && page.n > 1) { page.gated = true; }
                    return {list: j.aweme_list || [], more: !!j.has_more, status: j.status_code, gated: page.gated};
                });
            }
        },
        history: {
            name: "观看历史",
            fetch: function (page) {
                return Bridge.get("/aweme/v1/web/history/read/", {max_cursor: String(page.cursor || 0), count: "20"}).then(function (j) {
                    page.cursor = j.max_cursor || 0;
                    return {list: j.aweme_list || [], more: !!j.has_more && !!j.max_cursor, status: j.status_code};
                });
            }
        },
        like: {
            name: "喜欢",
            fetch: function (page, opts) {
                return Bridge.get("/aweme/v1/web/aweme/favorite/", {
                    sec_user_id: opts.secUid, max_cursor: String(page.cursor || 0), min_cursor: "0",
                    whale_cut_token: "", cut_version: "1", count: "18"
                }).then(function (j) {
                    page.cursor = j.max_cursor || 0;
                    return {list: j.aweme_list || [], more: !!j.has_more && !!j.max_cursor, status: j.status_code};
                });
            }
        },
        collect: {
            name: "收藏",
            fetch: function (page) {
                return Bridge.post("/aweme/v1/web/aweme/listcollection/", {}, "cursor=" + (page.cursor || 0) + "&count=18").then(function (j) {
                    page.cursor = j.cursor || 0;
                    return {list: j.aweme_list || [], more: !!j.has_more, status: j.status_code};
                });
            }
        },
        /* opts.start：从第几集（偏移量）开始取 —— 选集按 48 集一组，每组一个流，从组的开头取；放到组的最后一集还会接着往后取。 */
        mix: {
            name: "合集",
            fetch: function (page, opts) {
                var from = page.n === 1 ? opts.start || 0 : page.cursor;
                return Bridge.get("/aweme/v1/web/mix/aweme/", {mix_id: opts.mixId, cursor: String(from), count: "12"}).then(function (j) {
                    page.cursor = j.cursor || 0;
                    return {list: j.aweme_list || [], more: !!j.has_more, status: j.status_code};
                });
            }
        }
    };

    function create(kind, opts) {
        var K = KINDS[kind];
        var items = [];
        var seen = {};
        var pos = -1;
        var page = {n: 1, cursor: 0};
        var more = true;
        var inflight = null;
        var fetches = 0;
        var fromCache = 0;
        /* 当成已经有了的条目（直播换一批时是正在放的那个直播间，新的一批不从它开始）。 */
        if (opts && opts.skip) { for (var k = 0; k < opts.skip.length; k++) { if (opts.skip[k]) { seen[opts.skip[k]] = true; } } }
        if (K.cache) {
            var cached = loadCache(kind);
            for (var c = 0; c < cached.length; c++) {
                seen[cached[c].id] = true;
                if (!(K.skipWatched && isWatched(cached[c].id))) { items.push(cached[c]); }
            }
            fromCache = cached.length;
        }
        function persist() { if (K.cache) { saveCache(kind, items.slice(pos + 1)); } }

        function fetchMore() {
            if (inflight) { return inflight; }
            if (!more) { return Promise.resolve(0); }
            var n = ++fetches;
            var t0 = Date.now();
            inflight = K.fetch(page, opts || {}).then(function (r) {
                page.n++;
                more = r.more;
                var added = 0, dup = 0, old = 0, fresh = 0, why = [];
                for (var i = 0; i < r.list.length; i++) {
                    var it = (K.norm || normalise)(r.list[i], why);
                    if (!it) { continue; }
                    if (seen[it.id]) { dup++; continue; }
                    if (K.skipWatched && isWatched(it.id)) { seen[it.id] = true; old++; continue; }
                    if (K.skipWatched) { fresh++; }
                    seen[it.id] = true;
                    items.push(it);
                    added++;
                }
                if (K.skipWatched) { bump(kind, fresh, old); }
                Log.report("feed", K.name + " 第" + n + "次 " + (Date.now() - t0) + "ms 回 " + r.list.length + " 条，新增 " + added +
                           (dup ? "，重复 " + dup : "") + (old ? "，电视上看过 " + old : "") + (why.length ? "，跳过 " + why.join("/") : "") +
                           (r.status ? "，status_code=" + r.status : "") + (more ? "" : "，没有更多了") +
                           (r.gated ? "（第 " + n + " 次只回了 status_code，" + (Account.loggedIn() ? "已登录" : "未登录") + "）" : "") +
                           " | 前方还有 " + (items.length - pos - 1));
                inflight = null;
                persist();
                return added;
            }, function (e) {
                inflight = null;
                Log.report("feed", K.name + " 第" + n + "次失败（" + e.message + "）");
                throw e;
            });
            return inflight;
        }

        /* 保证 pos 之后至少有 want 条。失败时退避重试，最多三轮 —— 全失败才交给调用方。 */
        function ensure(want) {
            if (items.length - pos - 1 >= want) { return Promise.resolve(); }
            var attempt = 0;
            function go() {
                if (!more) { return Promise.resolve(); }
                return fetchMore().then(function () {
                    if (items.length - pos - 1 >= want) { return; }
                    /* 一次回来全是重复/跳过也算「这一轮没长」，继续问，但计入尝试次数免得死循环。 */
                    if (++attempt >= 6) { return; }
                    return go();
                }, function (e) {
                    /* Argus 的 403（「Blocked by ArgusSecurityPlugin …」）每次都一样，再问两轮只是让观众多等 4.5 秒（2026-12-19 avvvfaky：
                     * 作者主页三次 Signature Not Found，6.3 秒才说没放行）。当场交出去。 */
                    if (++attempt >= 3 || /ArgusSecurityPlugin/.test(String(e && e.message))) { throw e; }
                    return new Promise(function (r) { setTimeout(r, 1500 * attempt); }).then(go);
                });
            }
            return go();
        }

        return {
            kind: kind,
            name: K.name,
            next: function () {
                return ensure(1).then(function () {
                    if (pos + 1 >= items.length) { throw new Error(items.length ? "没有更多了" : "这里是空的"); }
                    pos++;
                    persist();
                    ensure(LOOKAHEAD).catch(function () {});
                    return items[pos];
                });
            },
            prev: function () {
                if (pos <= 0) { return null; }
                pos--;
                return items[pos];
            },
            /* 作者主页网格：从第 i 条开始放。 */
            jump: function (i) {
                pos = i;
                persist();
                ensure(LOOKAHEAD).catch(function () {});
                return items[pos];
            },
            /* 网格往下翻：至少再多一条（失败重试、整页被跳过都由 ensure 兜着）。回新增了几条。 */
            loadMore: function () {
                var have = items.length;
                return ensure(have - pos).then(function () { return items.length - have; });
            },
            all: function () { return items; },
            hasMore: function () { return more; },
            gated: function () { return !!page.gated; },
            peekNext: function () { return items[pos + 1] || null; },
            peek: function (n) { return items[pos + n] || null; },
            current: function () { return items[pos] || null; },
            position: function () { return pos; },
            isEmpty: function () { return items.length === 0; },
            fromCache: function () { return fromCache; }
        };
    }

    return {
        create: create,
        played: played,
        /* 接口原样的一条作品 → 内部条目（不能放的回 null）。README 截图脚本按视频 id 指定头图时用（spike/desktop-harness/readme-shots.mjs 的 HERO_FROM）。 */
        fromAweme: function (a) { return normalise(a, []); },
        watchedReport: watchedReport,
        /* 放这一条用的地址：点播按这台电视的 H.264 上限挑档（条目里的 url 是 1080p 那档，缓存里的旧条目也一样）。 */
        /* 跳转接口不给地址的那条，是不是要在抖音里付费或看广告解锁（2026-12-30，TYMV-Q5HB）。列表里没有这个标记，只有单条详情有 charge_info；
         * 所以真的放不了才问一次。回 "paid"、""（没标），问不到回 "?"。
         * 签名桥好了才开始数 3 秒：开机先放缓存，桥要两三秒才好，一起数的话还没问就到点了（2026-12-30 电视上撞到）。一共最多 8 秒。 */
        refusedWhy: function (it) {
            return new Promise(function (ok) {
                setTimeout(function () { ok("?"); }, 8000);
                Bridge.ready().then(function () { setTimeout(function () { ok("?"); }, 3000); }, function () { ok("?"); });
                Bridge.get("/aweme/v1/web/aweme/detail/", {aweme_id: it.id}).then(function (j) {
                    var c = j && j.aweme_detail && j.aweme_detail.charge_info;
                    ok(c && c.is_charge_content && !c.has_paid ? "paid" : j && j.aweme_detail ? "" : "?");
                }).catch(function () { ok("?"); });
            });
        },
        urlOf: function (it) { return it.live || !it.uri ? it.url : playUrl(it.uri, ratioFor(it)); },
        ratioOf: function (it) { return it.live || !it.uri ? "" : ratioFor(it); },
        h264Cap: function () { return capH; },
        /* 这台电视放成过这么高的 H.264（1920 封顶）：直播挑档时，高过 1088 的 H.264 那一档只在放成过时才挑。 */
        h264Tall: function (h) { return tallH >= Math.min(h || FULL, FULL); },
        /* 一条 w x h 的 H.264 流解码失败（高过 1088，或宽过 1920）。这一下学到了上限就回 true（调用方用矮一档重放这一条）。 */
        h264Failed: function (h, w) {
            if (capH || !(h > CAP || w > CAP_W)) { return false; }
            var f = h > CAP ? Math.min(h, FULL) : FULL;       // 只是宽：放成过 1920 高的才不学
            if (tallH >= f) { return false; }
            capH = CAP;
            capF = f;
            try { localStorage.setItem(CAP_KEY, JSON.stringify({h: CAP, f: f, at: Date.now()})); } catch (e) {}
            return true;
        },
        /* 一条 h 高的 H.264 流放成了：记下来，以后不高于它的不学；够得着上次失败的高度，上限作废（回 true）。 */
        h264Played: function (h) {
            if (!(h > CAP) || h <= tallH) { return false; }
            tallH = h;
            var lifted = capH > 0 && h >= capF;
            if (lifted) { capH = capF = 0; }
            try { localStorage.setItem(TALL_OK_KEY, String(h)); if (lifted) { localStorage.removeItem(CAP_KEY); } } catch (e) {}
            return lifted;
        },
        h264Best: function () { return tallH; },
        /* 自测 --tall：参考机放得了高的，假装没放成过（"learn"，配合 Player 假装解不了），或者假装已经学到了（"cap"）；
         * "1440" 是只放成过 1440 高的（QRHP-7G6K）；false 回到存着的状态（参考机存着「放成过」，测试里学到的上限随之作废）。 */
        stTall: function (mode) {
            try {
                if (mode && stSaved === undefined) { stSaved = localStorage.getItem(CAP_KEY); }
                if (!mode && stSaved !== undefined) {
                    if (stSaved === null) { localStorage.removeItem(CAP_KEY); } else { localStorage.setItem(CAP_KEY, stSaved); }
                    stSaved = undefined;
                }
            } catch (e) {}
            if (mode) { tallH = mode === "1440" ? 1440 : 0; capH = mode === "cap" ? CAP : 0; capF = capH ? FULL : 0; return; }
            loadCap();
        },
        clearCache: function () {
            for (var k in KINDS) { if (KINDS.hasOwnProperty(k)) { try { localStorage.removeItem(cacheKey(k)); } catch (e) {} } }
        }
    };
})();
