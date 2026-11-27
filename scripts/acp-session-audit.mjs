#!/usr/bin/env node
// acp-session-audit.mjs — 只读审计真实会话文件，验证上下文压缩（ACP）插件部署后的行为。
//
// 判据均来自实机取证确认的路径指纹：
//  - 会话文件: <root>/<工作区>/session-*/session.v4.jsonl.zstd（root 用 --root 指定），
//    每行一个 JSON 事件 {type, seq, time(ms), data}。读取一律走 ./read-v4-session.mjs
//    的 decompressV4（拼接 zstd 帧，zstdDecompressSync 只解第一帧的坑已封装）。
//  - 插件 compress 路径（PASS 面）: compaction/summary 事件 data.rawOutput 数组文本含
//    块账本标记（$dshAcpBlockLedger），且 start→summary 时差 ≈0（<2s）。
//  - 宿主抢跑（HOST-PREEMPT）: compaction/summary 与同 compactionId 的 start 间隔 >18s、
//    事件 data 带 usage（{inputTokens,outputTokens}，正常插件轮次 summary 不带 usage）、
//    或 summary 含英文七段宿主模板标题 `## Primary Request and Intent` 或 `<compacted-summary>`
//    包装——即压缩由宿主兜底模板完成而非插件，修复前必须检出、修复后应为零。
//  - 旧中文模板（OLD-TEMPLATE）: summary 含 `## 主要需求与意图`（旧版插件残留）。
//  - ledger 对账（LEDGER-ZERO）: 带块账本标记的块要求 data.shadowedTokenCount>0
//    或 data.shadowedSeqs 非空。
//  - 注入回弹（RE-INJECT）: compaction/summary 后 ≤7 个事件内出现压缩前已见过的
//    instruction/注入行（按 source 文本前 64 字符哈希匹配）。
//  - 死行（DEAD-ROW）: nudge（上下文效率提示）的 Ranges 表里
//    `seq A..B · Nmsg ~Nt` 行，N<1143 计为死行（fold floor 回归信号）。
//  - note dedup（POINTER-DANGLING）: summary 含 `full handoff note lives in block <id>`
//    的指针块，id 须出现在本会话任一 compaction 事件的 compactionId/rawOutput 中。
//  - foldCost 粗对账（FOLDCOST, 仅 INFO）: tool/result 里 `one re-prefill of ~Nt` 的 N
//    与其后第一次请求 usage.input 差值比例 >3x 报 INFO。
//
// 纯只读：输出全部走 stdout，绝不写文件。告警非零 exit 1，全干净 exit 0。
//
// Usage:
//   node acp-session-audit.mjs [--since <Nd>] [--all] [--session <id子串>] [--root <dir>]
//     默认只扫最近修改的 1 个会话；--since Nd 扫最近 N 天内修改的全部；--all 全量；
//     --session 按 session-id 子串过滤；--root 指定会话根目录（必填或用环境变量
//     SESSION_ROOT，不设默认值——路径因部署而异）。

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
process.argv[1] = process.argv[1] || import.meta.url; // read-v4-session.mjs 顶层 main() 判定需要 argv[1]
import { decompressV4 } from './read-v4-session.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = process.env.SESSION_ROOT || null;

// ---------- 参数解析（无值/有值混合） ----------
const FLAG_NO_VALUE = new Set(['--all', '--json', '--help', '-h']);
function parseArgs(argv) {
	const out = { positional: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith('--')) { out.positional.push(a); continue; }
		const eq = a.indexOf('=');
		if (eq !== -1) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
		if (FLAG_NO_VALUE.has(a)) { out[a.slice(2)] = true; continue; }
		const next = argv[i + 1];
		if (next !== undefined && !next.startsWith('--')) { out[a.slice(2)] = next; i++; }
		else out[a.slice(2)] = true;
	}
	return out;
}
const args = parseArgs(process.argv.slice(2));
if (args.help || args.h) {
	console.log('usage: node acp-session-audit.mjs [--since <Nd>] [--all] [--session <id子串>] [--root <dir>]');
	console.log('  会话根目录：--root <dir> 或环境变量 SESSION_ROOT');
	process.exit(0);
}
const ROOT = typeof args.root === 'string' ? args.root : DEFAULT_ROOT;
if (!ROOT) {
	console.error('error: 会话根目录未指定——用 --root <dir> 或环境变量 SESSION_ROOT');
	process.exit(2);
}

// ---------- 收集会话文件 ----------
function listSessions(root) {
	const files = [];
	let dirs;
	try { dirs = readdirSync(root); } catch { return files; }
	for (const d of dirs) {
		const dp = join(root, d);
		let entries;
		try { entries = readdirSync(dp); } catch { continue; }
		for (const e of entries) {
			const fp = join(dp, e, 'session.v4.jsonl.zstd'); // 层级: root/<工作区>/<sessionId>/session.v4.jsonl.zstd
			try {
				if (statSync(fp).isFile()) files.push({ path: fp, dir: d, sessionId: e, mtime: statSync(fp).mtimeMs });
			} catch { /* no session file here */ }
		}
	}
	return files.sort((a, b) => b.mtime - a.mtime);
}
let candidates = listSessions(ROOT);
if (args.session && typeof args.session === 'string')
	candidates = candidates.filter(c => c.sessionId.includes(args.session) || c.dir.includes(args.session));
if (args.all) { /* 全量 */ }
else if (args.since && typeof args.since === 'string') {
	const days = parseFloat(args.since);
	if (!Number.isFinite(days) || days <= 0) { console.error('--since 需要 正数天数'); process.exit(2); }
	const cutoff = Date.now() - days * 86400_000;
	candidates = candidates.filter(c => c.mtime >= cutoff);
} else {
	candidates = candidates.slice(0, 1); // 默认最近 1 个
}

// ---------- 工具函数 ----------
const textOf = (parts) => Array.isArray(parts)
	? parts.map(p => (p && typeof p === 'object' && typeof p.text === 'string') ? p.text : '').join('\n')
	: (typeof parts === 'string' ? parts : '');
const h64 = (s) => createHash('sha256').update(s.slice(0, 64)).digest('hex').slice(0, 16);

function auditSession(c) {
	const buf = readFileSync(c.path);
	const { text } = decompressV4(buf);
	const events = [];
	for (const l of text.split('\n')) {
		if (!l.trim()) continue;
		try { events.push(JSON.parse(l)); } catch { /* skip malformed */ }
	}
	const mtimeStr = fmtTime(c.mtime);
	const r = {
		file: c.path, mtime: mtimeStr, events: events.length,
		compressOk: 0, preempt: [], oldTemplate: [], ledgerZero: [],
		reinject: [], deadRows: null, pointerDangling: [], foldcost: [],
		skipped: [],
	};
	// 全会话 compactionId 集合（POINTER-DANGLING 校验用）
	const allCompactionIds = new Set();
	const allRawOutputText = [];
	// 已见 instruction 行哈希（压缩前）
	const seenInstr = new Set();
	const collectInstr = (txt) => {
		for (const line of txt.split('\n')) {
			if (line.trim().length >= 80) seenInstr.add(h64(line));
		}
	};

	let pendingStarts = new Map(); // compactionId -> start time
	for (let i = 0; i < events.length; i++) {
		const ev = events[i];
		const d = ev.data || {};
		switch (ev.type) {
			case 'system/message':
			case 'developer/message':
				collectInstr(textOf((d.message && d.message.content) || d.content));
				break;
			case 'user/message': {
				const txt = textOf(d.content);
				// 注入类 user/message（注入指令、folded skill catalog 等）才算 instruction 行来源；
				// 普通正文 user 消息不算（避免把摘要正文回显误判为 RE-INJECT）
				if (txt.length > 200 && (txt.includes('AGENTS.md') || txt.includes('available_skills') || txt.includes('system-reminder') || txt.includes('skill catalog'))) collectInstr(txt);
				// nudge 死行检查
				if (r.deadRows === null && txt.includes('Ranges (')) {
					const rows = [];
					for (const line of txt.split('\n')) {
						const m = line.match(/seq\s+(\d+)\.\.(\d+)\s*·\s*\d+msg\s*~(\d+)t/);
						if (m && Number(m[3]) < 1143) rows.push(`${m[1]}..${m[2]} ~${m[3]}t`);
					}
					r.deadRows = rows;
				}
				break;
			}
			case 'tool/result': {
				const txt = textOf(d.content) || JSON.stringify(d);
				const m = txt.match(/one re-prefill of ~(\d+)t/);
				if (m) r.foldcost.push({ seq: ev.seq, n: Number(m[1]), input: null });
				break;
			}
			case 'assistant/message': {
				if (d.usage && d.usage.inputTokens) {
					// 填充最近的待对账 foldcost
					for (const fc of r.foldcost) if (fc.input === null) { fc.input = d.usage.inputTokens; fc.seqAfter = ev.seq; break; }
				}
				break;
			}
			case 'compaction/start':
				if (d.compactionId) { pendingStarts.set(d.compactionId, ev.time); allCompactionIds.add(d.compactionId); }
				break;
			case 'compaction/summary': {
				if (d.compactionId) allCompactionIds.add(d.compactionId);
				const startT = d.compactionId ? pendingStarts.get(d.compactionId) : undefined;
				const dt = startT ? (ev.time - startT) / 1000 : null;
				const sumTxt = textOf(d.summary);
				const rawTxt = textOf(d.rawOutput);
				allRawOutputText.push(rawTxt, sumTxt);
				const isLedger = rawTxt.includes('$dshAcpBlockLedger');
				const flags = [];
				if (dt !== null && dt > 18) flags.push(`gap ${dt.toFixed(1)}s`);
				if (d.usage && d.usage.inputTokens) flags.push(`input ${d.usage.inputTokens}`);
				if (sumTxt.includes('## Primary Request and Intent') || sumTxt.includes('<compacted-summary>')) flags.push('host-template');
				if (flags.length) r.preempt.push({ seq: ev.seq, dt, input: d.usage && d.usage.inputTokens, why: flags.join(', ') });
				if (sumTxt.includes('## 主要需求与意图')) r.oldTemplate.push({ seq: ev.seq });
				if (isLedger) {
					if ((d.shadowedTokenCount || 0) <= 0 && !(d.shadowedSeqs && d.shadowedSeqs.length)) {
						r.ledgerZero.push({ seq: ev.seq });
					} else {
						r.compressOk++;
					}
				}
				// RE-INJECT: 之后 ≤7 个事件内命中压缩前 instruction 哈希
				for (let k = i + 1; k <= i + 7 && k < events.length; k++) {
					const ev2 = events[k];
					const d2 = ev2.data || {};
					let t2 = null;
					if (ev2.type === 'system/message' || ev2.type === 'developer/message') t2 = textOf((d2.message && d2.message.content) || d2.content);
					else if (ev2.type === 'user/message') t2 = textOf(d2.content);
					if (!t2) continue;
					for (const line of t2.split('\n')) {
						if (line.trim().length < 80) continue;
						const h = h64(line);
						if (!seenInstr.has(h)) continue;
						// 区分：真正的注入回弹 = 指令注入 / 技能目录 / 系统注入行；
						// summary 正文回显（[Model-written summary...]）不算 —— 那是压缩块本身被重放的正常形态
						if (line.includes('[Model-written summary') || line.startsWith('## ') || line.includes('（已消费') ) { continue; }
						r.reinject.push({ seq: ev2.seq, after: ev.seq, sample: line.slice(0, 60) });
						break;
					}
					if (r.reinject.length && r.reinject[r.reinject.length - 1].seq === events[Math.min(i + 7, events.length - 1)]?.seq) break;
				}
				// 收集本事件之后这些事件本身的 instruction 行（下一轮压缩前可见）
				for (let k = i; k <= i + 7 && k < events.length; k++) {
					const ev2 = events[k], d2 = ev2.data || {};
					if (ev2.type === 'system/message' || ev2.type === 'developer/message') collectInstr(textOf((d2.message && d2.message.content) || d2.content));
					else if (ev2.type === 'user/message') { const t3 = textOf(d2.content); if (t3.length > 200 && (t3.includes('AGENTS.md') || t3.includes('available_skills') || t3.includes('system-reminder') || t3.includes('skill catalog'))) collectInstr(t3); }
				}
				// POINTER-DANGLING
				const pm = sumTxt.match(/full handoff note lives in block\s+(\S+)/);
				if (pm) {
					const id = pm[1];
					let found = false;
					for (const cid of allCompactionIds) if (cid === id) { found = true; break; }
					if (!found) for (const t of allRawOutputText) if (t.includes(id)) { found = true; break; }
					if (!found) r.pointerDangling.push({ seq: ev.seq, id });
				}
				break;
			}
			case 'compaction/prune':
				break;
		}
	}
	// foldCost INFO
	for (const fc of r.foldcost) {
		if (fc.input !== null) {
			const ratio = Math.abs(fc.input - fc.n) / Math.max(fc.n, 1);
			if (ratio > 3) fc.info = `~${fc.n}t vs input ${fc.input} (${(fc.input / Math.max(fc.n, 1)).toFixed(1)}x)`;
			else fc.info = null;
		} else fc.info = null;
	}
	return r;
}

function fmtTime(ms) {
	const d = new Date(ms);
	const p = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------- 汇总输出 ----------
let scanned = 0, clean = 0;
const totals = { preempt: 0, oldTemplate: 0, ledgerZero: 0, reinject: 0, deadRow: 0, pointerDangling: 0, foldcost: 0 };
let exitBad = false;
for (const c of candidates) {
	let r;
	try { r = auditSession(c); } catch (e) {
		console.log(`== ${c.dir} ==\n  ERROR: ${e.message}`);
		exitBad = true; scanned++;
		continue;
	}
	scanned++;
	const name = basename(dirname(c.path));
	const lines = [];
	let verdict = 'CLEAN', reasons = [];
	totals.preempt += r.preempt.length;
	totals.oldTemplate += r.oldTemplate.length;
	totals.ledgerZero += r.ledgerZero.length;
	totals.reinject += r.reinject.length;
	totals.pointerDangling += r.pointerDangling.length;
	totals.foldcost += r.foldcost.filter(f => f.info).length;
	totals.deadRow += r.deadRows ? r.deadRows.length : 0;
	if (r.preempt.length) { reasons.push('host-preempt present'); exitBad = true; }
	if (r.oldTemplate.length) { reasons.push('old-template present'); exitBad = true; }
	if (r.ledgerZero.length) { reasons.push('ledger-zero present'); exitBad = true; }
	if (r.reinject.length) { reasons.push('re-inject present'); exitBad = true; }
	if (r.pointerDangling.length) { reasons.push('pointer-dangling present'); exitBad = true; }
	verdict = reasons.length ? 'ATTENTION (' + reasons.join(', ') + ')' : 'CLEAN';
	if (reasons.length === 0) clean++;

	const pre = r.preempt.length ? ` | HOST-PREEMPT: ${r.preempt.length} (${r.preempt.map(p => `seq${p.seq}${p.dt !== null ? ', ' + p.dt.toFixed(1) + 's' : ''}${p.input ? ', input ' + p.input : ''}`).join('; ')})` : '';
	const old = r.oldTemplate.length ? ` | OLD-TEMPLATE: ${r.oldTemplate.length} (${r.oldTemplate.map(o => 'seq' + o.seq).join(',')})` : '';
	lines.push(`  acp-compress: ${r.compressOk} ok${pre}${old}`);
	const dr = r.deadRows === null ? 'SKIP (nudge not found)' : `${r.deadRows.length} rows<1143t${r.deadRows.length ? ' [' + r.deadRows.slice(0, 3).join('; ') + (r.deadRows.length > 3 ? '; …' : '') + ']' : ''}`;
	lines.push(`  LEDGER-ZERO: ${r.ledgerZero.length}${r.ledgerZero.length ? ' (seq' + r.ledgerZero.map(x => x.seq).join(',') + ')' : ''} | RE-INJECT: ${r.reinject.length}${r.reinject.length ? ' (seq' + r.reinject.map(x => x.seq).join(',') + ')' : ''} | DEAD-ROW: ${dr} | POINTER-DANGLING: ${r.pointerDangling.length}${r.pointerDangling.length ? ' (seq' + r.pointerDangling.map(x => x.seq).join(',') + ')' : ''}`);
	const fcInfo = r.foldcost.filter(f => f.info).length;
	if (fcInfo) lines.push(`  FOLDCOST INFO: ${fcInfo} (${r.foldcost.filter(f => f.info).map(f => `seq${f.seqAfter}: ${f.info}`).join('; ')})`);
	console.log(`== ${name} (mtime ${r.mtime}, ${r.events} events) ==`);
	for (const l of lines) console.log(l);
	console.log(`  verdict: ${verdict}`);
}
console.log(`\nSUMMARY: scanned ${scanned}, clean ${clean}, HOST-PREEMPT ${totals.preempt}, OLD-TEMPLATE ${totals.oldTemplate}, LEDGER-ZERO ${totals.ledgerZero}, RE-INJECT ${totals.reinject}, DEAD-ROW ${totals.deadRow}, POINTER-DANGLING ${totals.pointerDangling}, FOLDCOST-INFO ${totals.foldcost}`);
process.exit(exitBad ? 1 : 0);
