// 二游日历 · 扩展构建脚本
//
// 为什么要构建：Chromium 扩展**不允许运行时从 CDN 取代码**（MV3 明令禁止远程代码），
// 所以 gacha-calendar-core 必须内联进扩展自己的 js 里。
//
// 产物（dist/，直接"加载已解压的扩展程序"指向它即可）：
//   dist/manifest.json
//   dist/background.js                  ← background service worker（不依赖 core）
//   dist/popup.html / popup.css / popup.js
//   dist/options.html / options.css / options.js
//   dist/icons/icon-{16,32,48,128}.png
//   dist/core-version.js                ← 构建时生成，供设置页显示 core 版本
//
// ⚠️ 四个入口（popup / options / panel / refresh-worker）共用**同一份 core**：
//    用 esbuild 的代码分割（--splitting）产出 dist/chunk-<hash>.js，入口只留自己的代码。
//    以前每个入口各自 --bundle，core 被复制 4 份（约 +1.2 MB）。chunk 文件名带内容哈希，
//    入口用相对路径 import 它；页面/Service Worker 都按 ESM 加载。
//
// 用法：
//   node build.mjs           构建到 dist/
//   node build.mjs --zip     构建并打包 dist/ → release/gacha-calendar-extension-<version>.zip
//   node build.mjs --check   只校验（不写盘）：dist/ 是否与当前源码一致

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(ROOT, "src");
const DIST = path.join(ROOT, "dist");
const RELEASE = path.join(ROOT, "release");

const args = process.argv.slice(2);
const CHECK = args.includes("--check");
const ZIP = args.includes("--zip");
/** --verify：额外产出 dist/verify.js（仅用于自动化验证，不参与扩展运行逻辑）。 */
const VERIFY = args.includes("--verify");

function fail(msg) {
	console.error("✗ " + msg);
	process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));

// —— 一致性校验：package.json 与 manifest.json 的版本必须相同 ——
if (pkg.version !== manifest.version) {
	fail(`版本号不一致：package.json=${pkg.version} manifest.json=${manifest.version}`);
}

// —— core 依赖必须已安装（构建要把它内联进来）——
const corePkgPath = path.join(ROOT, "node_modules", "gacha-calendar-core", "package.json");
if (!fs.existsSync(corePkgPath)) {
	fail("未安装依赖，请先运行：npm install");
}
const corePkg = JSON.parse(fs.readFileSync(corePkgPath, "utf8"));

// —— 版本落地：dist/ 里的 manifest 版本跟 package.json 走 ——
manifest.version = pkg.version;

// —— 需要复制到 dist 的静态资源 ——
const STATIC = [
	// background service worker 直接 import 它（不经过打包），所以必须原样复制
	["src/remind.js", "remind.js"],
	["src/time-utils.js", "time-utils.js"],
	// background.js 直接 import 它（原样复制的 SW 依赖这份文件）
	["src/proxy.js", "proxy.js"],
	["src/popup.html", "popup.html"],
	["src/popup.css", "popup.css"],
	["src/options.html", "options.html"],
	["src/options.css", "options.css"],
	// 新日程面板（实验特性）的页面宿主与样式
	// 新日程面板的 popup 宿主（工具栏弹窗，520×600）
	["src/popup-panel.html", "popup-panel.html"],
	// declarativeNetRequest 静态规则（给 GameKee CDN 注入 Referer）
	["src/dnr.json", "dnr.json"],
	["src/schedule/schedule.css", "schedule.css"]
];

/**
 * i18n 消息目录：`src/_locales/<locale>/messages.json` → `dist/_locales/...`。
 *
 * 为什么必须有：manifest 的 `name` / `description` 用 `__MSG_xxx__` 占位符后，
 * 浏览器（和商店）靠 `_locales` 才能解析出真实文案；缺了它扩展名会变成字面量 `__MSG_...__`。
 * 另外 Partner Center **只把包里 `_locales` 存在的语言列为可用的商店一览语言** ——
 * 这正是"想给商店加中文一览"必须走 i18n 的原因（否则只能填它自动识别的 en-US）。
 */
function localeFiles() {
	const base = path.join(ROOT, "src", "_locales");
	const out = [];
	if (!fs.existsSync(base)) return out;
	for (const locale of fs.readdirSync(base)) {
		const f = path.join(base, locale, "messages.json");
		if (fs.existsSync(f)) out.push([f, `_locales/${locale}/messages.json`]);
	}
	return out;
}

const ICON_SIZES = [16, 32, 48, 128];

function ensureDir(dir) {
	fs.mkdirSync(dir, { recursive: true });
}

/** 定位 esbuild 可执行文件。
 *  说明：本仓库**不依赖 npm 的 .bin 垫片**（那是 shell 包装，部分受限环境下无法执行），
 *  直接用平台预编译二进制。装依赖的方式见 README_Dev.md 的「构建」一节。 */
function esbuildBin() {
	const candidates = [];
	if (process.platform === "win32") {
		candidates.push(
			path.join(ROOT, "node_modules", "@esbuild", "win32-x64", "esbuild.exe"),
			path.join(ROOT, "node_modules", "esbuild", "esbuild.exe")
		);
	} else if (process.platform === "darwin") {
		candidates.push(
			path.join(ROOT, "node_modules", "@esbuild", process.arch === "arm64" ? "darwin-arm64" : "darwin-x64", "bin", "esbuild"),
			path.join(ROOT, "node_modules", "esbuild", "bin", "esbuild")
		);
	} else {
		candidates.push(
			path.join(ROOT, "node_modules", "@esbuild", process.arch === "arm64" ? "linux-arm64" : "linux-x64", "bin", "esbuild"),
			path.join(ROOT, "node_modules", "esbuild", "bin", "esbuild")
		);
	}
	for (const c of candidates) if (fs.existsSync(c)) return c;
	fail("未找到 esbuild 可执行文件，请先安装依赖（见 README_Dev.md「构建」一节）");
}

/**
 * 一次 esbuild 构建产出**全部** JS：四个入口 + 共享 chunk（core 只出现一份）。
 *
 * 关键参数：
 *   --splitting            多个入口共享的模块提取成 chunk（这正是减体积的来源）
 *   --format=esm           页面用 <script type="module">、SW 是 type: module，都吃 ESM
 *   --outbase=src          产物文件名保持 popup.js / options.js / panel.js / refresh-worker.js
 *   --chunk-names=chunk-[hash]   chunk 名带内容哈希（变内容就换名，入口里的 import 同步更新）
 *
 * ⚠️ --verify 时会额外打一个入口：把 verify-boot.js 与 background.js 一起打包成 ESM
 *    （verify 模式下 background 也是 bundle，需要和 worker 共用 chunk，不能再用 IIFE）。
 */
function bundleAll(entries, verifyEntry) {
	const args = [
		...entries.map((e) => path.join(SRC, e)),
		"--bundle",
		"--splitting",
		"--format=esm",
		"--target=chrome102",
		"--platform=browser",
		"--legal-comments=none",
		// React 的入口靠这个环境变量在 开发版/生产版 之间二选一；
		// 不定义的话 esbuild 会保留两条分支、运行时落到**开发版**（体积大 5 倍且带调试告警）。
		'--define:process.env.NODE_ENV="production"',
		"--log-level=warning",
		`--outdir=${DIST}`,
		`--outbase=${SRC}`,
		"--entry-names=[name]",
		"--chunk-names=chunk-[hash]",
		// 构建体积报告写到仓库根（_*.json 已在 .gitignore 里），不进扩展包
		`--metafile=${path.join(ROOT, "_meta.json")}`
	];
	if (verifyEntry) args.push(...verifyEntry);
	execFileSync(esbuildBin(), args, { cwd: ROOT, stdio: "inherit" });
}

// —— 图标：从 src/icons 复制；缺失则明确报错（避免商店上架时才发现没图标）——
function copyIcons() {
	for (const size of ICON_SIZES) {
		const from = path.join(SRC, "icons", `icon-${size}.png`);
		if (!fs.existsSync(from)) fail(`缺少图标 src/icons/icon-${size}.png（运行 node make-icons.mjs 生成）`);
		if (!CHECK) fs.copyFileSync(from, path.join(DIST, "icons", `icon-${size}.png`));
	}
}

// —— 组装产物清单（内容 → 目标路径）——
/** 构建标记：`<git短sha>+<本地时间>`。版本号要等指令才改，开发期靠它分辨构建新旧。 */
function computeBuildId() {
	let sha = "nogit";
	try {
		sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
	} catch {
		/* 没有 git 也能构建 */
	}
	const d = new Date();
	const pad = (n) => String(n).padStart(2, "0");
	const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" + pad(d.getHours()) + pad(d.getMinutes());
	return sha + "+" + stamp;
}
let BUILD_ID = "dev";

function buildArtifacts() {
	const out = new Map();
	// manifest：写出前统一版本号，键顺序固定（Chrome 对 manifest_version 开头更友好）
	const mf = {
		manifest_version: manifest.manifest_version,
		name: manifest.name,
		version: manifest.version,
		description: manifest.description,
		// default_locale 必须显式带上：name/description 是 __MSG_ 占位符，
		// 缺了它浏览器无法解析（会直接显示 __MSG_...__ 字面量），商店也认不出可用语言。
		default_locale: manifest.default_locale,
		icons: manifest.icons,
		action: manifest.action,
		options_ui: manifest.options_ui,
		background: manifest.background,
		permissions: manifest.permissions,
		host_permissions: VERIFY ? ["http://127.0.0.1/*", ...manifest.host_permissions] : manifest.host_permissions,
		minimum_chrome_version: manifest.minimum_chrome_version,
		// ⚠️ 这里是**字段白名单**：新增 manifest 顶层字段必须加进来，否则会被静默丢弃。
		//    2026-10-21 踩过：declarative_net_request 没加 ⇒ dist 里没有规则集，
		//    GameKee CDN 的 Referer 注入不生效，且 SW 里 chrome.declarativeNetRequest 为 undefined。
		...(manifest.declarative_net_request ? { declarative_net_request: manifest.declarative_net_request } : {})
	};
	out.set("manifest.json", JSON.stringify(mf, null, 2) + "\n");
	// background.js：正常构建原样复制（保持可读、便于审查）；
	// --verify 时把自检入口一起打进去（由 esbuild 内联 core），用于自动化验证。
	if (!VERIFY) {
		out.set(
			"background.js",
			fs.readFileSync(path.join(SRC, "background.js"), "utf8").replaceAll("__BUILD_ID__", BUILD_ID)
		);
	}
	// core 版本（设置页显示用）
	out.set("core-version.js", `export const CORE_VERSION = ${JSON.stringify(corePkg.version)};\n`);
	// 静态资源
	for (const [from, to] of STATIC) out.set(to, fs.readFileSync(path.join(ROOT, from), "utf8"));
	// i18n 消息（name / description 是 __MSG_ 占位符，靠它解析）
	for (const [from, to] of localeFiles()) out.set(to, fs.readFileSync(from, "utf8"));
	return out;
}

function main() {
	BUILD_ID = computeBuildId();
	// ⚠️ 清空 dist：否则**上一次构建的残留文件**会留在产物里（v0.2.23 踩到：删了
//    src/panel.html 之后 dist/panel.html 还在，虽然不在打包清单，但容易误判）。
fs.rmSync(DIST, { recursive: true, force: true });
ensureDir(DIST);
	ensureDir(path.join(DIST, "icons"));

	const artifacts = buildArtifacts();

	if (CHECK) {
		let bad = 0;
		for (const [rel, content] of artifacts) {
			const p = path.join(DIST, rel);
			if (!fs.existsSync(p)) {
				console.error(`  缺失  ${rel}`);
				bad++;
				continue;
			}
			const same = fs.readFileSync(p, "utf8") === content;
			console.log(`  ${same ? "一致" : "不一致"}  ${rel}`);
			if (!same) bad++;
		}
		// 打包产物（js）与图标也要比
		for (const rel of ["popup.js", "options.js", "panel.js", "refresh-worker.js"]) {
			if (!fs.existsSync(path.join(DIST, rel))) {
				console.error(`  缺失  ${rel}（需先 build）`);
				bad++;
			}
		}
		// 代码分割后必须有共享 chunk，否则说明 --splitting 没生效（core 又被复制多份）
		if (!fs.readdirSync(DIST).some((f) => /^chunk-.+\.js$/.test(f))) {
			console.error("  缺失  共享 chunk（chunk-*.js）—— --splitting 没生效？");
			bad++;
		}
		if (bad) fail(`${bad} 项与 dist/ 不一致 —— 请运行 node build.mjs`);
		console.log("\n✓ dist/ 与源码一致");
		return;
	}

	for (const [rel, content] of artifacts) {
		// 产物里现在有嵌套路径（_locales/<locale>/messages.json），先建目录
		ensureDir(path.dirname(path.join(DIST, rel)));
		fs.writeFileSync(path.join(DIST, rel), content, "utf8");
	}
	copyIcons();
	// 清掉历史遗留的验证产物：`--verify` 曾生成过 verify.js / verify.html，
	// 正常构建必须把它们删掉，否则会被打进上架包（多余代码 = 审核风险）。
	for (const stale of ["verify.js", "verify.html"]) {
		const p = path.join(DIST, stale);
		if (fs.existsSync(p)) {
			fs.rmSync(p, { force: true });
			console.log(`  已移除历史验证产物 ${stale}`);
		}
	}
	// 一次构建产出全部 JS：四个入口 + 共享 core chunk
	const entries = ["popup.js", "options.js", "panel.js", "refresh-worker.js"];
	if (VERIFY) {
		// --verify：把"启动自检"打进一个 ESM 入口，构建后改名为 background.js
		// （service worker 一定会执行，是验证的可靠落点）
		const tmpEntry = "_bg-verify-entry.js";
		fs.writeFileSync(
			path.join(SRC, tmpEntry),
			'import "./verify-boot.js";\nimport "./background.js";\n',
			"utf8"
		);
		try {
			bundleAll(entries, [path.join(SRC, tmpEntry)]);
		} finally {
			fs.rmSync(path.join(SRC, tmpEntry), { force: true });
		}
		const built = path.join(DIST, "_bg-verify-entry.js");
		if (!fs.existsSync(built)) fail("--verify 构建缺少 _bg-verify-entry.js 产物");
		fs.renameSync(built, path.join(DIST, "background.js"));
	} else {
		bundleAll(entries);
	}
	// 验证入口（可选）：自检跑在 background service worker 里（见 src/verify-boot.js）。
	// 这里不再产出额外的验证页面 —— 经实测，本机 Chrome 下 chrome-extension:// 页面难以可靠加载，
	// 而 service worker 一定会执行，是更可信的验证落点。

	// 构建标记落盘（设置页「关于」显示；background 里也注入了同一个值）
	fs.writeFileSync(
		path.join(DIST, "build-info.js"),
		`// 由 build.mjs 生成（不要手改）\nexport const BUILD_ID = ${JSON.stringify(BUILD_ID)};\nexport const BUILT_AT = ${JSON.stringify(new Date().toISOString())};\n`,
		"utf8"
	);

	// 产物摘要（便于人工核对与写 release notes）
	const digest = (rel) => {
		const b = fs.readFileSync(path.join(DIST, rel));
		return { size: b.length, sha: crypto.createHash("sha256").update(b).digest("hex") };
	};
	console.log(`\n写出 dist/（扩展版本 ${pkg.version}，内联核心 gacha-calendar-core@${corePkg.version}）`);
	const listed = ["manifest.json", "background.js", ...fs.readdirSync(DIST).filter((f) => f.endsWith(".js")).sort()];
	for (const rel of [...new Set(listed)]) {
		if (!fs.existsSync(path.join(DIST, rel))) continue;
		const d = digest(rel);
		console.log(`  ${rel.padEnd(22)} ${String(d.size).padStart(7)} B  sha256=${d.sha.slice(0, 16)}`);
	}

	if (ZIP) {
		ensureDir(RELEASE);
		const zipPath = path.join(RELEASE, `gacha-calendar-extension-${pkg.version}.zip`);
		fs.rmSync(zipPath, { force: true });
		// 自带极简 ZIP 打包（store 模式，不压缩）：不依赖 PowerShell / 外部依赖。
		//
		// 为什么不用 `Compress-Archive`：它在受限环境下会因写进度条失败
		// （Write-Progress → "Access is denied" 0x5）而**不产出文件却仍以 0 退出** ——
		// 于是 release 目录看起来"打包成功"，实际没有 zip（本项目踩过一次）。
		const entries = [];
		const walk = (dir, base) => {
			for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, e.name);
				const rel = base ? `${base}/${e.name}` : e.name;
				if (e.isDirectory()) walk(full, rel);
				else entries.push({ name: rel, data: fs.readFileSync(full) });
			}
		};
		walk(DIST, "");
		entries.sort((a, b) => a.name.localeCompare(b.name));

		const crcTable = (() => {
			const t = new Uint32Array(256);
			for (let n = 0; n < 256; n++) {
				let c = n;
				for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
				t[n] = c >>> 0;
			}
			return t;
		})();
		const crc32 = (buf) => {
			let c = 0xffffffff;
			for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
			return (c ^ 0xffffffff) >>> 0;
		};

		const locals = [];
		const centrals = [];
		let offset = 0;
		for (const e of entries) {
			const nameBuf = Buffer.from(e.name, "utf8");
			const crc = crc32(e.data);
			// 用 deflate（method=8）压缩：js 产物压缩率很高（830 KB → 约 170 KB）
			const deflated = zlib.deflateRawSync(e.data, { level: 9 });
			const useDeflate = deflated.length < e.data.length;
			const payload = useDeflate ? deflated : e.data;
			const method = useDeflate ? 8 : 0;
			const compSize = payload.length;
			const rawSize = e.data.length;

			const local = Buffer.alloc(30);
			local.writeUInt32LE(0x04034b50, 0);
			local.writeUInt16LE(20, 4); // version needed
			local.writeUInt16LE(0, 6); // flags
			local.writeUInt16LE(method, 8);
			local.writeUInt16LE(0, 10); // time
			local.writeUInt16LE(0x21, 12); // date (1980-01-01)
			local.writeUInt32LE(crc, 14);
			local.writeUInt32LE(compSize, 18);
			local.writeUInt32LE(rawSize, 22);
			local.writeUInt16LE(nameBuf.length, 26);
			local.writeUInt16LE(0, 28); // extra len
			locals.push(local, nameBuf, payload);

			const central = Buffer.alloc(46);
			central.writeUInt32LE(0x02014b50, 0);
			central.writeUInt16LE(20, 4);
			central.writeUInt16LE(20, 6);
			central.writeUInt16LE(0, 8);
			central.writeUInt16LE(method, 10);
			central.writeUInt16LE(0, 12);
			central.writeUInt16LE(0x21, 14);
			central.writeUInt32LE(crc, 16);
			central.writeUInt32LE(compSize, 20);
			central.writeUInt32LE(rawSize, 24);
			central.writeUInt16LE(nameBuf.length, 28);
			central.writeUInt16LE(0, 30);
			central.writeUInt16LE(0, 32);
			central.writeUInt16LE(0, 34);
			central.writeUInt16LE(0, 36);
			central.writeUInt32LE(0, 38);
			central.writeUInt32LE(offset, 42);
			centrals.push(central, nameBuf);

			offset += local.length + nameBuf.length + payload.length;
		}
		const centralBuf = Buffer.concat(centrals);
		const end = Buffer.alloc(22);
		end.writeUInt32LE(0x06054b50, 0);
		end.writeUInt16LE(entries.length, 8);
		end.writeUInt16LE(entries.length, 10);
		end.writeUInt32LE(centralBuf.length, 12);
		end.writeUInt32LE(offset, 16);
		fs.writeFileSync(zipPath, Buffer.concat([...locals, centralBuf, end]));
		console.log(`\n打包: ${path.relative(ROOT, zipPath)}（${entries.length} 个文件，${(fs.statSync(zipPath).size / 1024).toFixed(1)} KB）`);
	}
}

main();
