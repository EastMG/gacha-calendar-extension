// 时间戳统一用毫秒。只有源站文本需要时区；界面和浮动日历在最后一步换成本地时间。
const formatters = new Map();
function offsetAt(zone, ts) {
	if (zone == null || zone === "") return -new Date(ts).getTimezoneOffset();
	if (/^[+-]?\d+$/.test(zone)) return Math.abs(+zone) <= 840 ? +zone : NaN;
	const offset = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(zone);
	if (offset) {
		const n = Number(offset[2]) * 60 + Number(offset[3] || 0);
		return n <= 840 && !(+offset[3] >= 60) ? (offset[1] === "+" ? n : -n) : NaN;
	}
	try {
		if (!formatters.has(zone)) {
			formatters.set(zone, new Intl.DateTimeFormat("en-US", {
				timeZone: zone, timeZoneName: "longOffset"
			}));
		}
		const label = formatters.get(zone).formatToParts(ts).find(p => p.type === "timeZoneName").value;
		return label === "GMT" ? 0 : /^GMT[+-]/.test(label) ? offsetAt(label, ts) : NaN;
	} catch {
		return NaN;
	}
}

function epoch(value) {
	// 游戏数据中的裸 10 位数字可能是秒，不能误当成 1970 年的毫秒。
	if (typeof value === "number") return Number.isSafeInteger(value) && value >= 1e11 && value <= 8640000000000000 ? value : null;
	const m = /^(\d{10,16})\s*(ms|s)?$/i.exec(String(value ?? "").trim());
	if (!m || (!m[2] && m[1].length < 12)) return null;
	return epoch(Number(m[1]) * (m[2]?.toLowerCase() === "s" ? 1000 : 1));
}

function parts(value, zone) {
	const ts = epoch(value);
	if (ts !== null) return { ts };
	const str = String(value ?? "").trim().replaceAll("：", ":").replace(/年|月|\//g, "-").replace(/日\s*/, " ").trim();
	const m = /^(?:(\d{4})-)?(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?)?(?:\s*[(（]?(Z|(?:UTC|GMT)?[+-]\d{1,2}(?::?\d{2})?)[)）]?)?$/.exec(str);
	if (!m) return null;
	return {
		year: Number(m[1]) || null, month: +m[2], day: +m[3],
		hour: +(m[4] || 0), minute: +(m[5] || 0), second: +(m[6] || 0),
		ms: Number((m[7] || "").padEnd(3, "0")), zone: m[8] === "Z" ? 0 : m[8] ?? zone
	};
}

// 通过源站墙钟回验，拒绝日期自动溢出以及夏令时跳过或重复的时刻。
function instant(p, year) {
	if (p.ts != null) return p.ts;
	const y = p.year ?? year;
	if (!y || p.hour > 23 || p.minute > 59 || p.second > 59) return null;
	const wall = Date.UTC(y, p.month - 1, p.day, p.hour, p.minute, p.second, p.ms);
	const d = new Date(wall);
	if (d.getUTCFullYear() !== y || d.getUTCMonth() + 1 !== p.month || d.getUTCDate() !== p.day) return null;
	const offsets = new Set([offsetAt(p.zone, wall - 86400000), offsetAt(p.zone, wall + 86400000)]);
	const times = [...offsets].filter(Number.isFinite).map(off => wall - off * 60000)
		.filter(t => t + offsetAt(p.zone, t) * 60000 === wall);
	return times.length === 1 ? times[0] : null;
}

export function parseInstant(value, zone) {
	const p = parts(value, zone);
	return p ? instant(p) : null;
}

function yearAt(ts, zone) {
	return new Date(ts + offsetAt(zone, ts) * 60000).getUTCFullYear();
}

function splitRange(text) {
	return String(text ?? "").trim().split(/\s*(?:~|～|至|—|–|→|－|到)\s*|\s+-\s+|(?<=后|日|\d:\d\d)-(?=\d{1,4}[年/月-])/);
}

// 未写年份的旧缓存以公告时间或最近一次成功抓取为参照，避免跨年后整段向后漂一年。
export function parseDisplayRange(text, now = Date.now(), zone, announcedAt) {
	const pair = splitRange(text);
	if (pair.length !== 2) return null;
	const a = parts(pair[0], zone), b = parts(pair[1], zone);
	if (!a || !b) return null;
	const ref = parseInstant(announcedAt, zone) ?? Number(now);
	if (!Number.isFinite(ref)) return null;
	const startYear = a.ts ? yearAt(a.ts, zone) : a.year;
	const endYear = b.ts ? yearAt(b.ts, zone) : b.year;
	// 跨年 = 结束的「月日」早于开始（不能只比月份：同月内结束日早于开始日同样是跨年）
	const mdKey = (x) => x.month * 100 + x.day;
	const crosses = mdKey(b) < mdKey(a) ? 1 : 0;
	const base = startYear ?? (endYear ? endYear - crosses : yearAt(ref, zone));
	const candidates = startYear || endYear ? [base] : [base, base - 1, base + 1];
	let best = null, distance = Infinity;
	for (const year of candidates) {
		const startTs = instant(a, year), endTs = instant(b, year + crosses);
		if (startTs == null || endTs == null || endTs <= startTs) continue;
		const gap = Math.max(0, startTs - ref, ref - endTs);
		if (gap < distance) {
			best = { startTs, endTs };
			distance = gap;
		}
	}
	return best;
}

const UPDATE = /(?:版本更新|维护|更新|公测开服|开服)后/;
function partialRange(text, now, zone, ref) {
	const full = parseDisplayRange(text, now, zone, ref);
	if (full) return full;
	const pair = splitRange(text);
	// 不把「版本更新后」解释成当天零点。保留起点原文，独立使用明确的截止时刻。
	const deadline = pair.length === 1 && /截止|结束/.test(text);
	if (!deadline && !(pair.length === 2 && (UPDATE.test(pair[0]) || /^(?:未知|待定)?$/.test(pair[0])))) return null;
	const endText = deadline ? text.replace(/^(?:截止(?:时间)?|结束时间)\s*[:：]?\s*|\s*(?:截止|结束)$/g, "") : pair[1];
	const b = parts(endText, zone);
	if (!b) return null;
	const anchor = parseInstant(ref, zone) ?? +now;
	let y = yearAt(anchor, zone);
	if (!b.year && !b.ts) {
		const closest = [y, y - 1, y + 1].map(year => instant(b, year)).filter(Number.isFinite)
			.sort((a, b) => Math.abs(a - anchor) - Math.abs(b - anchor))[0];
		if (closest == null) return null;
		return { startTs: null, endTs: closest };
	}
	const endTs = instant(b, y);
	return endTs == null ? null : { startTs: null, endTs };
}

export function primaryItem(record, side) {
	const pool = side === "gacha";
	const list = pool ? record.gacha : record.events;
	if (!Array.isArray(list)) return null;
	const title = pool ? record.banner : record.event;
	return list.find(x => x?.source === "primary") ??
		list.find(x => x && title && (x.title === title || x.show === title)) ??
		(list.length === 1 && !title ? list[0] : null);
}

export function resolveTime(record, side, now = Date.now(), sourceZone) {
	return resolveItemTime(primaryItem(record, side), now, primaryTimeFields(record, side, sourceZone));
}

// 游戏级旧字段只描述主条目，不能用于补齐其他卡池或活动。
export function primaryTimeFields(record, side, sourceZone) {
	const pool = side === "gacha";
	const prefix = pool ? "banner" : "event";
	return {
		tz: record.tz ?? sourceZone,
		okAt: record.announcedAt ?? record.announced_at ?? record.okAt,
		dates: record[prefix + "Dates"],
		raw: record[prefix + "DatesRaw"],
		startTs: record[prefix + "StartTs"] ?? (pool ? record.startTs : null),
		endTs: record[prefix + "EndTs"] ?? (pool ? record.endTs : null),
		isPermanent: record[prefix + "Permanent"] === true || (!pool && record.isPermanent === true)
	};
}

// 每条记录优先使用自己的时间戳，缺失时才解析该条目的档期。
export function resolveItemTime(item, now, fallback = {}) {
	item ??= {};
	const zone = (item.tz === "" ? null : item.tz) ?? fallback.tz;
	const ref = item.announcedAt ?? item.announced_at ?? fallback.okAt;
	const dates = String(fallback.dates || "");
	const raw = String(item.raw || fallback.raw || dates);
	const start = parseInstant(item.startTs ?? fallback.startTs, zone);
	const end = parseInstant(item.endTs ?? fallback.endTs, zone);
	const startLabel = UPDATE.test(raw) ? splitRange(raw)[0].trim() : "";
	const permanent = item.isPermanent === true || item.longTerm === true || fallback.isPermanent === true ||
		/^(?:永久(?:开放|有效)?|常驻|长期开放)$/.test(raw.trim());
	if (permanent) return { state: "long", startTs: null, endTs: null, raw };
	let startTs = start, endTs = end;
	if (startTs == null || endTs == null) {
		const texts = [...new Set([raw, dates].filter(Boolean))];
		const explicit = texts.filter(t => /\d{4}[-/年]|T\d\d:/.test(t));
		for (const t of [...explicit, ...texts.filter(t => !explicit.includes(t))]) {
			const r = partialRange(t, now, zone, ref);
			if (!r) continue;
			startTs ??= r.startTs;
			endTs ??= r.endTs;
			if (endTs != null && startTs != null) break;
		}
	}
	if (/版本更新后|维护后/.test(startLabel) && start == null) startTs = null;
	// 2099 是部分旧来源的占位日期，单靠它不能认定永久开放。
	if (endTs == null || (startTs != null && startTs >= endTs) || new Date(endTs).getUTCFullYear() === 2099) {
		return { state: "unknown", startTs: null, endTs: null, raw, startLabel };
	}
	const state = +now >= endTs ? "ended" : startTs != null && +now < startTs ? "wait" : "live";
	return { state, startTs, endTs, raw, startLabel };
}

export function badgeCount(records, now, limit, zones = {}) {
	let count = 0;
	for (const [id, record] of Object.entries(records || {})) {
		if (!record || typeof record !== "object") continue;
		for (const side of ["gacha", "event"]) {
			const { endTs } = resolveTime(record, side, now, zones[id]);
			if (endTs > now && endTs <= limit) count++;
		}
	}
	return count;
}
