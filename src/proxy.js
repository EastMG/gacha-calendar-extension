// 代发跨域请求的公共实现（background SW 与后台刷新 worker 共用）。
//
// 为什么单独成文件：background.js 是**原样复制**进 dist 的（保持可读、便于商店审查），
// 而后台刷新 worker 要走 esbuild 打包（内联 core）。两者都需要同一份白名单与 fetch 逻辑，
// 抽到这里以后只有一处实现，避免"改了白名单只改了一半"。
//
// 安全红线：**必须保留主机白名单**。没有它，本 worker 就是一个
// "任意内网地址请求器"（SSRF）；调用方还必须校验消息来源。

/** 允许代发的主机白名单（与 manifest.host_permissions 同源，精确或子域匹配）。 */
export const ALLOW_HOSTS = [
	"act-api-takumi-static.mihoyo.com",
	"act.mihoyo.com",
	"ak-webview.hypergryph.com",
	"ak.hypergryph.com",
	"aki-gm-resources-back.aki-game.com",
	"aki-gm-resources.aki-game.com",
	"allthings.how",
	"api-grp-rgn1.jimi-global.com",
	"api-grp.manjuu.com",
	"api-takumi-static.mihoyo.com",
	"api-takumi.mihoyo.com",
	"api-web.bluearchive.jp",
	"api.atlasacademy.io",
	"api.biligame.com",
	"api.fz.wiki",
	"api.umapyoi.net",
	"bang-dream-on.bushimo.jp",
	"bannerhistory.app",
	"bbs-api.miyoushe.com",
	"bekr66d8pd-833ej8ymdl32y5zpbknx.microcms.io",
	"bestdori.com",
	"bh3.mihoyo.com",
	"bluearchive-cn.com",
	"bluearchive.jp",
	"end.canmoe.com",
	"endfield.wiki.gg",
	"fgo.wiki",
	"forum.nexon.com",
	"fz.wiki",
	"gachatracker.app",
	"game.bilibili.com",
	"game.granbluefantasy.jp",
	"game.xiaomi.com",
	"game8.co",
	"gamekee.com",
	"gametora.com",
	"gbf-wiki.com",
	"gbf.wiki",
	"gf2-web-preregister-api.sunborngame.com",
	"gf2.sunborngame.com",
	"gh-proxy.com",
	"granbluefantasy.com",
	"granbluefantasy.jp",
	"hlr.163.com",
	"ht.wanmei.com",
	"infinitynikki.nuanpaper.com",
	"is1-ssl.mzstatic.com",
	"l11-web-api.biligames.com",
	"l11-web-api.komoejoy.com",
	"le3-prod-bili-gs-fever.bilibiligame.net",
	"m.cafe.daum.net",
	"media-cdn-zspms.kurogame.com",
	"melonpapapapa-n.com",
	"nikki4.papegames.cn",
	"notice.sl916.com",
	"official.nami-game.com",
	"p5x.wanmei.com",
	"planet.mihoyo.com",
	"prd-game-a-granbluefantasy.akamaized.net",
	"prod-gacha-public-cn-outer.hygxbgd.com",
	"promilia.wiki",
	"prts.wiki",
	"raw.githubusercontent.com",
	"re.bluepoch.com",
	"sekai-world.github.io",
	"soli-reso.com",
	"spica.wiki",
	"sr.mihoyo.com",
	"stellasora.yostar.cn",
	"storage.moegirl.org.cn",
	"uma.komoejoy.com",
	"umamusume.com",
	"umamusume.jp",
	"unavatar.io",
	"web-news.hypergryph.com",
	"webapi.browndust2.com",
	"wiki.biligame.com",
	"wikiwiki.jp",
	"wqmt.aisnogames.com",
	"www.azurlane.jp",
	"www.benghuai.com",
	"www.biligame.com",
	"www.biligames.com",
	"www.browndust2.com",
	"www.gamekee.com",
	"www.ldshop.gg",
	"www.miyoushe.com",
	"www.princessconnect.so-net.tw",
	"www.silverpalace.cn",
	"www.sl916.com",
	"www.taptap.cn",
	"yh.wanmei.com",
	"yyjl.mihoyo.com",
	"yys.163.com",
	"zzz.mihoyo.com"
];

// 注：UA 常量已删。`User-Agent` 属 forbidden header name，浏览器里脚本设不上，
// 保留只会让人误以为"扩展在伪装 UA"。真要改 UA 只能用 declarativeNetRequest
// （与 Referer 同一条路），目前没有这个需要。

/** 请求超时（与 DSH 宿主代理的 15s 保持一致）。 */
const TIMEOUT_MS = 15000;

export function hostAllowed(hostname) {
	return ALLOW_HOSTS.some((allow) => hostname === allow || hostname.endsWith("." + allow));
}

/**
 * 代发一次请求。
 * 契约（对应 core 的 transport.fetchViaProxy）：
 *   入参 { url, referer?, headers?, body?, noOrigin? }
 *   出参 目标站【原始 body 字符串】；失败时 throw（core 会归一成"网络不通/超时/HTTP xxx"）
 * 注意：body 允许为空串（"")，此时按 GET 处理；有 body 时以 POST + JSON 发出。
 *
 * ⚠️ 这里**不能**指望自己能设 `Origin` / `Referer` / `User-Agent`：
 *   fetch 规范把它们列为 forbidden header name，浏览器会静默丢弃（实测：构造 Request 后
 *   这三个头一个都不剩，只剩 `Accept`）。因此：
 *   · 真实扩展本来就**不会**发 `Origin` ⇒ core 针对闪耀暖暖要求的 `noOrigin` 天然满足，
 *     无需在这里处理（入参里带了也不用管）；
 *   · GameKee CDN 需要的 `Referer` 由 `dnr.json` 的 modifyHeaders 规则注入 —— 那才是生效路径；
 *   · 需要别的请求头时同样走 DNR，或在 `headers` 里放**非** forbidden 的名字。
 */
export async function proxyFetch(msg) {
	let target;
	try {
		target = new URL(msg.url);
	} catch {
		throw new Error("bad-url");
	}
	if (target.protocol !== "https:") throw new Error("bad-protocol");
	if (!hostAllowed(target.hostname)) throw new Error("host-not-allowed:" + target.hostname);

	const headers = {
		Accept: "application/json, text/plain, */*"
	};
	// 额外请求头（如 GameKee 需要 game-alias）
	if (msg.headers && typeof msg.headers === "object") {
		for (const [k, v] of Object.entries(msg.headers)) {
			if (typeof v === "string" || typeof v === "number") headers[k] = String(v);
		}
	}

	const init = { headers, redirect: "follow" };
	if (typeof msg.body === "string" && msg.body !== "") {
		init.method = "POST";
		headers["Content-Type"] = "application/json; charset=utf-8";
		init.body = msg.body;
	}

	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
	try {
		const res = await fetch(target.href, { ...init, signal: ac.signal });
		const text = await res.text();
		if (!res.ok) throw new Error("http-" + res.status);
		return text;
	} finally {
		clearTimeout(timer);
	}
}
