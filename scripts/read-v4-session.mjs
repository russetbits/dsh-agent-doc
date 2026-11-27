#!/usr/bin/env node
// read-v4-session.mjs — Read a v4 session file (.v4.jsonl.zstd) correctly.
//
// v4 session files are CONCATENATED zstd frames (one frame per appended event
// batch). zlib.zstdDecompressSync silently decompresses ONLY the first frame
// (the session header) — no error, no warning. Using it directly makes every
// real session look like a 1-line "empty shell" (real-world incident: 302
// sessions misjudged as empty and deleted). ALWAYS read v4 files through
// this script — never hand-roll zstdDecompressSync on the raw buffer.
//
// Usage:
//   node read-v4-session.mjs <session.v4.jsonl.zstd> [--filter <substring>] [--json <seq-a,seq-b|seq>]
//     --filter <s>  print only lines containing <s> (plain substring)
//     --json a,b    extract full JSON objects for event seq values a,b,...
//     --count       print line count + frame count only
//   Output goes to stdout (UTF-8). Exit 0 on success.

import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xB5, 0x2F, 0xFD]); // zstd frame magic

/** Split a concatenated-zstd buffer into frames and decompress each one. */
export function decompressV4(buffer) {
	const frames = [];
	let idx = buffer.indexOf(MAGIC);
	while (idx !== -1) {
		const next = buffer.indexOf(MAGIC, idx + 4);
		frames.push([idx, next === -1 ? buffer.length : next]);
		idx = next;
	}
	if (frames.length === 0) throw new Error('no zstd frames found (bad magic) — not a v4 session file?');
	let text = '';
	for (const [a, b] of frames) {
		text += zstdDecompressSync(buffer.subarray(a, b)).toString('utf8') + '\n';
	}
	return { text, frameCount: frames.length };
}

function main() {
	const args = process.argv.slice(2);
	const file = args[0];
	if (!file || file.startsWith('--')) {
		console.error('usage: node read-v4-session.mjs <file.v4.jsonl.zstd> [--filter <s>] [--json a,b] [--count]');
		process.exit(2);
	}
	const get = (flag) => {
		const i = args.indexOf(flag);
		return i !== -1 ? args[i + 1] : undefined;
	};
	const filter = get('--filter');
	const jsonSeqs = get('--json');
	const countOnly = args.includes('--count');

	const buf = readFileSync(file);
	const { text, frameCount } = decompressV4(buf);
	const lines = text.split('\n').filter((l) => l.trim().length > 0);

	if (countOnly) {
		console.log(JSON.stringify({ file, frameCount, lines: lines.length }));
		return;
	}
	if (jsonSeqs !== undefined) {
		const want = new Set(jsonSeqs.split(',').map((s) => Number(s.trim())));
		for (const l of lines) {
			try {
				const j = JSON.parse(l);
				if (want.has(j.seq)) {
					console.log(JSON.stringify(j));
					want.delete(j.seq);
				}
			} catch { /* skip malformed line */ }
		}
		return;
	}
	if (filter !== undefined) {
		for (const l of lines) if (l.includes(filter)) console.log(l);
		return;
	}
	// default: dump all lines
	process.stdout.write(text);
}

	// 作为模块导入时（无 argv[1] 或 argv[1] 是别的脚本）不执行 main；?? '' 防 undefined 崩溃
	const self = (process.argv[1] ?? '').replace(/\\/g, '/');
	if (import.meta.url === 'file://' + self || self.endsWith('read-v4-session.mjs')) {
	main();
}
