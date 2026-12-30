// 时间解析回归测试（src/time-utils.js + 各入口接入）：不依赖浏览器 / 网络 / 本机时区。
// 运行：node tools/test-time-utils.mjs
//
// 重点锁住 2026-12-31 前后的真实事故：
//   跨年窗口带年份（core 0.15.5 的 fmtWindow 输出）→ 旧 parseDisplayRange 返回 null → 面板全部显示「长期」；
//   以及提醒/角标曾经按本机时区猜文本、不认年号格式 / 日文韩文日期、「版本更新后」只有截止时间。
import { parseInstant, parseDisplayRange, resolveTime, resolveItemTime, primaryItem, primaryTimeFields, badgeCount } from "../src/time-utils.js";
import { buildIcs } from "../src/ics.js";
import { displayTimeCell } from "../src/view-helpers.js";
import { remindItemsOf, remindToastOf } from "../src/remind.js";
import { scheduleNormalize, scheduleMeta } from "../src/schedule/schedule-view.js";

let failed = 0;
let passed = 0;
function check(name, cond, detail = "") {
	console.log(`  ${cond ? "✓" : "✗"} ${name}${!cond && detail ? "  " + detail : ""}`);
	if (cond) passed++;
	else failed++;
}
const at = (iso) => Date.parse(iso);
const SH = "Asia/Shanghai";
const TOKYO = "Asia/Tokyo";
const NOW = new Date("2026-12-30T04:00:00+08:00"); // 12 月底：跨年窗口正当时
const NOW_MS = NOW.getTime();

console.log("=== 1. parseInstant：文本/时间戳 + 源站时区 ===");
{
	check("带时区的文本", parseInstant("2026-12-16 10:00", SH) === at("2026-12-16T10:00:00+08:00"));
	check("日文年月日写法", parseInstant("2027年1月8日11:59", TOKYO) === at("2027-01-08T11:59:00+09:00"));
	check("斜杠写法", parseInstant("2027/01/26 14:59", SH) === at("2027-01-26T14:59:00+08:00"));
	check("毫秒时间戳原样", parseInstant(1797386400000, SH) === 1797386400000);
	check("无效日期不自动溢出（2 月 31 日）", parseInstant("2026-02-31 00:00", SH) === null);
	check("无法解析返回 null", parseInstant("明天维护后", SH) === null);
}

console.log("\n=== 2. parseDisplayRange：跨年 / 同月跨年 / 带年份 / 时区 ===");
{
	const expectStart = at("2026-12-04T09:00:00+08:00");
	const expectEnd = at("2027-01-13T05:59:00+08:00");
	const inDec = parseDisplayRange("12-04 09:00 ~ 01-13 05:59", NOW, SH);
	check("12 月看跨年无年份窗口 → 终点落次年", !!inDec && inDec.startTs === expectStart && inDec.endTs === expectEnd, JSON.stringify(inDec));
	const inJan = parseDisplayRange("12-04 09:00 ~ 01-13 05:59", new Date("2027-01-03T12:00:00+08:00"), SH);
	check("1 月看同一窗口 → 起点仍是上一年（不是 2027-12）", !!inJan && inJan.startTs === expectStart && inJan.endTs === expectEnd, JSON.stringify(inJan));

	const inDecWithYear = parseDisplayRange("2026-12-20 12:00 ~ 2027-01-05 03:59", NOW, SH);
	check("带年份的跨年窗口（core 0.15.5 形态）",
		!!inDecWithYear && inDecWithYear.startTs === at("2026-12-20T12:00:00+08:00") && inDecWithYear.endTs === at("2027-01-05T03:59:00+08:00"),
		JSON.stringify(inDecWithYear));

	const sameMonth = parseDisplayRange("12-28 12:00 ~ 12-05 12:00", NOW, SH);
	check("同月跨年（结束日早于开始日）→ 终点补次年（与 DSH 0.15.5 对齐）",
		!!sameMonth && sameMonth.startTs === at("2026-12-28T12:00:00+08:00") && sameMonth.endTs === at("2027-12-05T12:00:00+08:00"),
		JSON.stringify(sameMonth));

	const oneYear = parseDisplayRange("2026-12-28 12:00 ~ 01-05 12:00", NOW, SH);
	check("起点带年份、终点缺年份：按跨年补次年",
		!!oneYear && oneYear.endTs === at("2027-01-05T12:00:00+08:00"), JSON.stringify(oneYear));

	const tokyo = parseDisplayRange("12-31 23:00 ~ 01-01 01:00", new Date("2026-12-30T12:00:00+09:00"), TOKYO);
	check("按源站时区（Asia/Tokyo）还原绝对时刻",
		!!tokyo && tokyo.startTs === at("2026-12-31T23:00:00+09:00") && tokyo.endTs === at("2027-01-01T01:00:00+09:00"),
		JSON.stringify(tokyo));

	check("无效日期窗口返回 null", parseDisplayRange("2026-02-31 00:00 ~ 2026-03-02 12:00", NOW, SH) === null);
	check("单边文本不接受", parseDisplayRange("4.8版本更新后 ~ 02-01 03:59", NOW, SH) === null);
}

console.log("\n=== 3. resolveTime：优先 core 数组时间戳，绝不借用别的条目 ===");
{
	const gStart = at("2026-12-23T10:00:00+08:00");
	const gEnd = at("2027-01-13T11:59:00+08:00");
	const rec = {
		name: "崩坏：星穹铁道", banner: "主池", roles: "R1、R2",
		bannerDates: "这不是一个可解析的显示文本", bannerDatesRaw: "源站原文",
		gacha: [
			{ title: "副池", show: "副池", startTs: at("2026-12-24T12:00:00+08:00"), endTs: at("2027-01-10T12:00:00+08:00"), tz: SH, raw: "副池原文", source: "entry" },
			{ title: "主池", show: "R1、R2", startTs: gStart, endTs: gEnd, tz: SH, raw: "源站原文", source: "primary", roles: ["R1", "R2"] }
		],
		events: []
	};
	const t = resolveTime(rec, "gacha", NOW, SH);
	check("主条目用 core 的 startTs/endTs（显示文本坏了也不影响）", t.state === "live" && t.startTs === gStart && t.endTs === gEnd, JSON.stringify(t));
	check("primaryItem 选 source:'primary' 而不是排在 0 的副池", primaryItem(rec, "gacha")?.title === "主池");

	const noTime = {
		banner: "主池", bannerDates: "", events: [],
		gacha: [
			{ title: "主池", show: "主池", startTs: null, endTs: null, tz: SH, raw: "", source: "primary" },
			{ title: "副池", show: "副池", startTs: gStart, endTs: gEnd, tz: SH, raw: "", source: "entry" }
		]
	};
	const t2 = resolveTime(noTime, "gacha", NOW, SH);
	check("主条目没时间 ⇒ unknown，绝不借用副池的起止（旧版会把它当长期）", t2.state === "unknown" && t2.startTs === null && t2.endTs === null, JSON.stringify(t2));

	const fields = primaryTimeFields({ bannerDates: "x", okAt: 123, tz: TOKYO }, "gacha", SH);
	check("primaryTimeFields 只取主条目的游戏级字段", fields.dates === "x" && fields.okAt === 123 && fields.tz === TOKYO, JSON.stringify(fields));
}

console.log("\n=== 4. 只有截止时间 / 版本更新后 / 长期 / 未知 ===");
{
	const ev = (dates, extra = {}) => resolveTime({ event: "活动", eventDates: dates, eventDatesRaw: dates, okAt: at("2026-12-30T12:00:00+08:00"), events: [], ...extra }, "event", NOW, SH);

	const upd = ev("7.3版本更新后 ~ 2027/01/26 14:59");
	check("「版本更新后 ~ 带年份截止」：只取截止、状态在期",
		upd.state === "live" && upd.startTs === null && upd.endTs === at("2027-01-26T14:59:00+08:00") && upd.startLabel === "7.3版本更新后", JSON.stringify(upd));

	const updNoYear = ev("4.8版本更新后 ~ 02-01 03:59");
	check("「版本更新后 ~ 无年份截止」：按公告时间补年份",
		updNoYear.state === "live" && updNoYear.startTs === null && updNoYear.endTs === at("2027-02-01T03:59:00+08:00"), JSON.stringify(updNoYear));

	const deadline = ev("截止 2027-01-01 03:59");
	check("「截止 <时刻>」单边截止：只要截止时间",
		deadline.state === "live" && deadline.startTs === null && deadline.endTs === at("2027-01-01T03:59:00+08:00"), JSON.stringify(deadline));

	const long = ev("长期开放");
	check("「长期开放」→ long（起止皆空）", long.state === "long" && long.endTs === null, JSON.stringify(long));

	const term = resolveTime({ event: "活动", eventDates: "", events: [{ title: "活动", show: "活动", source: "primary", startTs: null, endTs: null, tz: SH, longTerm: true, raw: "" }] }, "event", NOW, SH);
	check("core 数组条目 longTerm:true → long", term.state === "long" && term.endTs === null, JSON.stringify(term));

	const bad = ev("2026-02-31 00:00 ~ 2026-03-02 00:00");
	check("无效日期 → unknown（不再冒充长期）", bad.state === "unknown" && bad.endTs === null, JSON.stringify(bad));

	const ended = ev("2026-12-01 00:00 ~ 2026-12-20 00:00");
	check("已结束窗口 → ended", ended.state === "ended" && ended.endTs === at("2026-12-20T00:00:00+08:00"), JSON.stringify(ended));

	const wait = ev("2027-01-05 00:00 ~ 2027-01-20 00:00");
	check("未开始窗口 → wait", wait.state === "wait" && wait.startTs === at("2027-01-05T00:00:00+08:00"), JSON.stringify(wait));
}

console.log("\n=== 5. 来源时区参与解析（提醒时刻曾偏 1 小时） ===");
{
	const jp = { event: "日本活动", eventDates: "12-31 23:00 ~ 01-01 01:00", eventDatesRaw: "12-31 23:00 ~ 01-01 01:00", okAt: at("2026-12-30T12:00:00+09:00"), events: [] };
	const t = resolveTime(jp, "event", new Date("2026-12-31T23:30:00+09:00"), TOKYO);
	check("Asia/Tokyo 文本按 +09:00 还原（不是按本机 +08:00）",
		t.state === "live" && t.startTs === at("2026-12-31T23:00:00+09:00") && t.endTs === at("2027-01-01T01:00:00+09:00"), JSON.stringify(t));

	const kr = { event: "韩国活动", eventDates: "2026-12-29 12:00 ~ 2027-01-08 11:59", eventDatesRaw: "12월 29일(화) 12:00 ~ 2027년 1월 8일(금) 11:59", events: [] };
	const k = resolveTime(kr, "event", NOW, "Asia/Seoul");
	check("韩文原文的 raw 不影响已带年份的 Dates 解析", k.state === "live" && k.endTs === at("2027-01-08T11:59:00+09:00"), JSON.stringify(k));
}

console.log("\n=== 6. 新日程：主条目 + 并列条目（core 数组） ===");
{
	const g = {
		id: "hsr", name: "崩坏：星穹铁道", tz: SH, okAt: at("2026-12-30T12:00:00+08:00"),
		banner: "主池", roles: "R1、R2", bannerDates: "2026-12-23 10:00 ~ 2027-01-13 11:59",
		event: "主活动", eventDates: "4.8版本更新后 ~ 02-01 03:59", eventDatesRaw: "4.8版本更新后 ~ 02-01 03:59", eventHover: "",
		gacha: [
			{ key: "g0", title: "副池", show: "副池", source: "entry", startTs: at("2026-12-24T12:00:00+08:00"), endTs: at("2027-01-10T12:00:00+08:00"), tz: SH, raw: "副池原文" },
			{ key: "g1", title: "主池", show: "R1、R2", roles: ["R1", "R2"], source: "primary", startTs: at("2026-12-23T10:00:00+08:00"), endTs: at("2027-01-13T11:59:00+08:00"), tz: SH, raw: "主池原文" }
		],
		events: [
			{ key: "e0", title: "主活动", show: "主活动", source: "primary", startTs: null, endTs: at("2027-02-01T03:59:00+08:00"), tz: SH, raw: "4.8版本更新后 ~ 02-01 03:59" }
		]
	};
	const it = scheduleNormalize(g, "gacha", NOW);
	check("主条目：不再因为带年份文本而变「长期」", it && it.state === "live" && it.endTs === at("2027-01-13T11:59:00+08:00"), JSON.stringify({ state: it?.state, endTs: it?.endTs }));
	check("卡池主条目不因为排在数组第 2 位而走错", it?.title === "主池", it?.title);
	const meta = scheduleMeta(it, NOW);
	check("主条目 meta 显示区间 + 倒计时", /→ .* · 还剩 /.test(meta) && !meta.includes("长期"), meta);

	const evIt = scheduleNormalize(g, "event", NOW);
	check("开始未知的活动：state=live 且 startTs=null", evIt && evIt.state === "live" && evIt.startTs === null && evIt.endTs === at("2027-02-01T03:59:00+08:00"), JSON.stringify({ state: evIt?.state, startTs: evIt?.startTs }));
	const evMeta = scheduleMeta(evIt, NOW);
	check("开始未知：meta 写「截止」并保留倒计时", /截止 · 还剩 /.test(evMeta), evMeta);

	const genshinEvent = { state: "live", startTs: at("2026-12-16T10:00:00+08:00"), endTs: at("2027-01-26T14:59:00+08:00"), remain: at("2027-01-26T14:59:00+08:00") - NOW_MS, g: { id: "genshin" }, isG: false };
	const gm = scheduleMeta(genshinEvent, NOW);
	check("原神活动有明确起点时照常显示区间（无 id 硬编码）", gm.includes("→") && gm.includes("还剩") && !gm.includes("截止"), gm);

	const unknownMeta = scheduleMeta({ state: "unknown", startTs: null, endTs: null, remain: 0, startLabel: "4.8版本更新后", g: { id: "hsr" }, isG: false }, NOW);
	check("unknown：给开始条件原文 + 未知", unknownMeta === "4.8版本更新后 · 未知", unknownMeta);
}

console.log("\n=== 7. 旧 popup：displayTimeCell ===");
{
	const dates = "2026-12-16 10:00 ~ 2027-01-26 14:59";
	const time = resolveTime({ eventDates: dates, tz: SH, okAt: NOW_MS }, "event", NOW, SH);
	const cell = displayTimeCell(dates, NOW, time);
	check("带年份日期显示倒计时（旧版只显示原文）", /^还剩 \d+天\d+小时\d+分钟$/.test(cell), cell);
	check("空日期 → 未知", displayTimeCell("", NOW, resolveTime({ eventDates: "" }, "event", NOW, SH)) === "未知");
	check("long → 长期", displayTimeCell("", NOW, { state: "long", startTs: null, endTs: null }) === "长期");
	check("ended → 已结束", displayTimeCell("", NOW, { state: "ended", startTs: null, endTs: null }) === "已结束");
	const waitTime = { state: "wait", startTs: NOW_MS + 2 * 86400000, endTs: NOW_MS + 5 * 86400000 };
	check("wait → 还有 X 开始", /^还有 2天0小时0分钟 开始$/.test(displayTimeCell("", NOW, waitTime)), displayTimeCell("", NOW, waitTime));
}

console.log("\n=== 8. 角标：3 天内到期计数（旧 parseBadgeRange 不认年份 → 漏） ===");
{
	const records = {
		a: { name: "A", banner: "b", bannerDates: "2026-12-29 00:00 ~ 2027-01-01 00:00", events: [] },
		b: { name: "B", banner: "b2", bannerDates: "2026-12-29 00:00 ~ 2027-01-10 00:00", events: [] },
		c: { name: "C", banner: "c", bannerDates: "2026-12-01 00:00 ~ 2026-12-29 00:00", events: [] },
		d: { name: "D", banner: "d", gacha: [{ title: "d", show: "d", source: "primary", startTs: at("2026-12-28T00:00:00+08:00"), endTs: at("2027-01-01T12:00:00+08:00"), tz: SH }], events: [] }
	};
	const limit = NOW_MS + 3 * 86400000;
	check("带年份的卡池计入；未到期/已结束/超出 3 天的不计（a + d = 2）", badgeCount(records, NOW_MS, limit, { a: SH, b: SH, c: SH, d: SH }) === 2, String(badgeCount(records, NOW_MS, limit, { a: SH, b: SH, c: SH, d: SH })));
	check("数组时间戳优先于显示文本（文本说 3 天内、数组说 10 天后 ⇒ 不计）", badgeCount({ x: { name: "X", banner: "b", bannerDates: "2026-12-29 00:00 ~ 2027-01-01 00:00", gacha: [{ title: "b", show: "b", source: "primary", startTs: at("2026-12-28T00:00:00+08:00"), endTs: at("2027-01-10T00:00:00+08:00"), tz: SH }], events: [] } }, NOW_MS, limit, { x: SH }) === 0);
}

console.log("\n=== 9. 提醒：源站时区 + 只有截止 ===");
{
	const games = {
		genshin: { name: "原神", banner: "池A", bannerDates: "2026-12-29 00:00 ~ 2027-01-01 00:00", event: "活动E", eventDates: "4.8版本更新后 ~ 02-01 03:59", eventDatesRaw: "4.8版本更新后 ~ 02-01 03:59", okAt: at("2026-12-30T12:00:00+08:00"), gacha: [], events: [] }
	};
	const items = remindItemsOf(games, NOW_MS, { genshin: SH });
	const gachaEnd = items.find((x) => x.side === "gacha" && x.kind === "end");
	const eventEnd = items.find((x) => x.side === "event" && x.kind === "end");
	check("卡池结束提醒：P = 2027-01-01 00:00 +08:00", !!gachaEnd && gachaEnd.T === at("2027-01-01T00:00:00+08:00"), JSON.stringify(gachaEnd?.T));
	check("只有截止的活动也生成提醒，startTs=null", !!eventEnd && eventEnd.T === at("2027-02-01T03:59:00+08:00") && eventEnd.startTs === null, JSON.stringify(eventEnd));
	check("不产生 start 提醒（开始时间未知 / 已开始）", items.every((x) => x.kind !== "start"), JSON.stringify(items.map((x) => x.kind)));
	const toast = remindToastOf(eventEnd, NOW_MS, "二游日历");
	check("通知正文：仅写「MM-DD HH:MM 截止」，不编开始时间", toast.lines.some((l) => /^\d\d-\d\d \d\d:\d\d 截止$/.test(l)), JSON.stringify(toast.lines));

	const jpGames = { jp: { name: "JP", banner: "b", bannerDates: "2026-12-31 23:00 ~ 2027-01-01 01:00", event: "", gacha: [], events: [] } };
	const jpItems = remindItemsOf(jpGames, NOW_MS, { jp: TOKYO });
	const jpEnd = jpItems.find((x) => x.kind === "end");
	const jpStart = jpItems.find((x) => x.kind === "start");
	check("提醒按源站时区（Tokyo）取 T，不受本机时区影响", !!jpEnd && jpEnd.T === at("2027-01-01T01:00:00+09:00") && !!jpStart && jpStart.T === at("2026-12-31T23:00:00+09:00"), JSON.stringify(jpItems.map((x) => x.T)));
}

console.log("\n=== 10. ICS：仅截止 → 单点事件（无 DTEND） ===");
{
	const gen = NOW_MS;
	const icsD = buildIcs([{ uid: "d@test", startTs: at("2027-01-26T14:59:00+08:00"), endTs: at("2027-01-26T14:59:00+08:00"), deadlineOnly: true, summary: "活动（截止）" }], gen);
	check("deadlineOnly 事件：有 DTSTART、无 DTEND", icsD.includes("DTSTART:") && !icsD.includes("DTEND:") && icsD.includes("SUMMARY:活动（截止）"), icsD.slice(0, 200));
	const icsN = buildIcs([{ uid: "n@test", startTs: at("2026-12-20T12:00:00+08:00"), endTs: at("2027-01-05T03:59:00+08:00"), summary: "普通" }], gen);
	check("普通事件：DTSTART 与 DTEND 都在", icsN.includes("DTSTART:") && icsN.includes("DTEND:"));
	const icsBad = buildIcs([{ uid: "b@test", startTs: NaN, endTs: at("2027-01-05T03:59:00+08:00"), summary: "坏" }, { uid: "c@test", startTs: 100, endTs: 100, summary: "零长" }], gen);
	check("无效/零长且非 deadlineOnly 的事件被过滤", !icsBad.includes("BEGIN:VEVENT"));
}

console.log("");
if (failed) {
	console.log(`✗ ${failed} 项未通过（${passed} 项通过）`);
	process.exit(1);
}
console.log(`✓ 时间解析全部用例通过（${passed} 项）`);