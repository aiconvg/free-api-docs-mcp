#!/usr/bin/env node
// 文档 MCP 单测（离线 mock 上游）：5 个文档工具 + 额度、查询参数契约、错误映射、鉴权、安全与 TTL。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startMockDocsUpstream, PDF_BYTES, XLSX_BYTES } from './mockDocsUpstream.js';
import { createContext } from '../src/context.js';
import { createArtifactStore } from '../src/lib/artifacts.js';
import { fetchPublicUrl } from '../src/lib/ssrf.js';
import { ToolError } from '../src/lib/errors.js';
import {
  TOOLS,
  convertDocumentTool,
  convertToMarkdownTool,
  convertTableTool,
  convertSubtitleTool,
  processChineseTextTool,
  getQuotaTool,
} from '../src/tools/index.js';

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok) passed++; else failed++;
};
const expectCode = async (fn, code) => {
  try {
    await fn();
    return { ok: false, detail: '未抛错' };
  } catch (e) {
    return { ok: e instanceof ToolError && e.code === code, detail: `${e?.name}:${e?.code}:${e?.message}` };
  }
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-mcp-test-'));
const mock = await startMockDocsUpstream();
try {
  const textB64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const fileOf = (s, filename) => ({ base64: textB64(s), filename });
  const makeCtx = (extra = {}) => createContext({
    transport: 'stdio',
    env: {
      FREE_API_BASE_URL: mock.url,
      MCP_ARTIFACT_DIR: tmpDir,
      MCP_ARTIFACT_TTL_SEC: '60',
      MCP_INLINE_MAX_BYTES: '1048576',
      ...(extra.env || {}),
    },
    token: extra.token !== undefined ? extra.token : 'good-token',
    allowGuest: extra.allowGuest,
    fetchUrlImpl: extra.fetchUrlImpl,
  });
  const lastReq = (pathname) => mock.state.requests.filter((r) => r.path === pathname).pop();

  // 1) SSRF
  const rPrivate = await expectCode(() => fetchPublicUrl('http://127.0.0.1:3001/a.docx'), 'URL_NOT_ALLOWED');
  check('文档 URL 拉取拒绝 loopback', rPrivate.ok, rPrivate.detail);
  const rMeta = await expectCode(() => fetchPublicUrl('http://169.254.169.254/latest/meta-data'), 'URL_NOT_ALLOWED');
  check('文档 URL 拉取拒绝云元数据地址', rMeta.ok, rMeta.detail);

  // 2) 工具注册表
  check('注册 6 个工具且名称唯一', TOOLS.length === 6 && new Set(TOOLS.map((t) => t.name)).size === 6
    && TOOLS.every((t) => t.inputSchema?.type === 'object' && t.outputSchema && t.annotations));
  check('convert_document schema 仅接受支持的输出格式', convertDocumentTool.zodSchema.safeParse({ file: fileOf('x', 'a.md'), to: 'exe' }).success === false);
  check('convert_subtitle schema 限制 offset 范围', convertSubtitleTool.zodSchema.safeParse({ file: fileOf('x', 'a.srt'), offset: 999999 }).success === false);
  check('process_chinese_text schema 拒绝未知 convert', processChineseTextTool.zodSchema.safeParse({ file: fileOf('x', 'a.txt'), convert: 'bad' }).success === false);
  check('convert_table schema 严格校验额外字段', convertTableTool.zodSchema.safeParse({ file: fileOf('x', 'a.csv'), extra: 1 }).success === false);

  // 3) convert_document
  const docPdf = await convertDocumentTool.handler({ file: fileOf('# Hi\n', 'note.md'), from: 'markdown', to: 'pdf' }, makeCtx());
  const docReq = lastReq('/doc/v1/convert');
  check('convert_document 请求参数与 raw body 正确', docReq.query.from === 'markdown' && docReq.query.to === 'pdf'
    && docReq.body.toString('utf8') === '# Hi\n' && docReq.headers['content-type'] === 'application/octet-stream');
  check('convert_document PDF 产物正确', docPdf.output.filename === 'note.pdf' && docPdf.output.mime === 'application/pdf'
    && docPdf.output.bytes === PDF_BYTES.length && docPdf.output.file_path && fs.existsSync(docPdf.output.file_path));
  const docHtml = await convertDocumentTool.handler({ file: fileOf('# Hi\n', 'note.md'), to: 'html', standalone: true }, makeCtx());
  check('convert_document HTML standalone 参数与产物正确', lastReq('/doc/v1/convert').query.standalone === '1'
    && docHtml.output.filename === 'note.html' && docHtml.output.mime.startsWith('text/html')
    && Buffer.from(docHtml.output.base64, 'base64').toString('utf8').includes('<html>'));
  const docGfm = await convertDocumentTool.handler({ file: fileOf('# Hi\n', 'note.md'), to: 'gfm' }, makeCtx());
  check('convert_document gfm 输出 .md 且无 standalone 参数', lastReq('/doc/v1/convert').query.standalone === undefined
    && docGfm.output.filename === 'note.md' && docGfm.output.mime.startsWith('text/markdown'));
  const docxRes = await convertDocumentTool.handler({ file: fileOf('# Hi\n', 'note.md'), to: 'docx' }, makeCtx());
  check('convert_document docx MIME 正确', docxRes.output.filename === 'note.docx'
    && docxRes.output.mime.includes('wordprocessingml'));

  // 4) convert_to_markdown
  const md = await convertToMarkdownTool.handler({ file: fileOf('pdfbytes', 'report.pdf') }, makeCtx());
  check('convert_to_markdown 请求 filename 并返回 markdown', lastReq('/md/v1/convert').query.filename === 'report.pdf'
    && md.markdown.includes('# Mock Title') && md.markdown_truncated === false
    && md.title === 'Mock Title' && md.chars === 28 && md.output.filename === 'report.md'
    && md.output.mime.startsWith('text/markdown') && Buffer.from(md.output.base64, 'base64').toString('utf8') === md.markdown);
  const mdBadExt = await expectCode(() => convertToMarkdownTool.handler({ file: fileOf('data', 'a.exe') }, makeCtx()), 'INVALID_PARAM');
  check('convert_to_markdown 上游 415 映射 INVALID_PARAM', mdBadExt.ok && mdBadExt.detail.includes('不支持的扩展名'), mdBadExt.detail);

  // 5) convert_table（文本输出）
  const tableCsv = await convertTableTool.handler({
    file: fileOf('a,b\n1,2\n', 'data.csv'),
    from: 'auto', to: 'json', header: true, bom: false,
  }, makeCtx());
  const tReq = lastReq('/table/v1/convert');
  check('convert_table 查询参数正确', tReq.query.filename === 'data.csv' && tReq.query.from === 'auto'
    && tReq.query.to === 'json' && tReq.query.header === '1' && tReq.query.bom === '0');
  check('convert_table JSON 文本结果与产物正确', tableCsv.content === '[{"name":"a","n":"1"}]\n'
    && tableCsv.content_truncated === false && tableCsv.from_format === 'csv' && tableCsv.to_format === 'json'
    && tableCsv.rows === 2 && tableCsv.data_rows === 1 && tableCsv.columns === 2
    && tableCsv.output.filename === 'data.json' && tableCsv.output.mime.startsWith('application/json'));
  const tableBom = await convertTableTool.handler({
    file: fileOf('a,b\n1,2\n', 'data.csv'), to: 'csv', header: false, bom: true, sheet: 'S1', sheet_name: 'Out',
  }, makeCtx());
  check('convert_table header/bom/sheet 字段映射正确', lastReq('/table/v1/convert').query.header === '0'
    && lastReq('/table/v1/convert').query.bom === '1' && lastReq('/table/v1/convert').query.sheet === 'S1'
    && lastReq('/table/v1/convert').query.sheetName === 'Out' && tableBom.output.filename === 'data.csv');

  // 6) convert_table（xlsx 二进制）
  const tableXlsx = await convertTableTool.handler({
    file: fileOf('a,b\n1,2\n', 'data.csv'), to: 'xlsx', sheet_name: '汇总',
  }, makeCtx());
  check('convert_table xlsx 二进制与响应头映射正确', lastReq('/table/v1/convert').query.sheetName === '汇总'
    && tableXlsx.output.filename === 'data.xlsx' && tableXlsx.output.mime.includes('spreadsheetml')
    && Buffer.from(tableXlsx.output.base64, 'base64').equals(XLSX_BYTES)
    && tableXlsx.rows === 2 && tableXlsx.total_rows === 3 && tableXlsx.columns === 2
    && tableXlsx.sheet === '汇总' && tableXlsx.duration_ms === 7);

  // 7) convert_subtitle
  const sub = await convertSubtitleTool.handler({
    file: fileOf('1\n00:00:01,000 --> 00:00:02,000\nHello\n', 'a.srt'),
    from: 'auto', to: 'vtt', offset: 1.5, wrap: 42, strip: true,
  }, makeCtx());
  const sReq = lastReq('/sub/v1/convert');
  check('convert_subtitle 查询参数正确', sReq.query.filename === 'a.srt' && sReq.query.from === 'auto'
    && sReq.query.to === 'vtt' && sReq.query.offset === '1.5' && sReq.query.wrap === '42' && sReq.query.strip === '1');
  check('convert_subtitle 文本与产物正确', sub.content.startsWith('WEBVTT') && sub.content_truncated === false
    && sub.cues === 1 && sub.from_format === 'srt' && sub.to_format === 'vtt'
    && sub.output.filename === 'a.vtt' && sub.output.mime.startsWith('text/vtt'));
  const subStripOff = await convertSubtitleTool.handler({
    file: fileOf('a', 'a.srt'), to: 'srt', strip: false, offset: -2,
  }, makeCtx());
  check('convert_subtitle strip=false 与负 offset 映射正确', lastReq('/sub/v1/convert').query.strip === '0'
    && lastReq('/sub/v1/convert').query.offset === '-2' && subStripOff.output.filename === 'a.srt');

  // 8) process_chinese_text
  const zh = await processChineseTextTool.handler({
    file: fileOf('这是测试文本。\n', 'text.txt'),
    convert: 'cn2twp', halfwidth: true, punct: 'cn', trim: true, remove_empty: true, dedupe: true,
  }, makeCtx());
  const zReq = lastReq('/zh/v1/process');
  check('process_chinese_text 查询参数正确', zReq.query.filename === 'text.txt' && zReq.query.convert === 'cn2twp'
    && zReq.query.halfwidth === '1' && zReq.query.punct === 'cn' && zReq.query.trim === '1'
    && zReq.query.removeEmpty === '1' && zReq.query.dedupe === '1');
  check('process_chinese_text 文本/统计/产物正确', zh.content === '這是測試文本。\n' && zh.content_truncated === false
    && zh.stats.nonEmptyLines === 1 && zh.chars === zh.content.length
    && zh.output.filename === 'text.clean.txt' && zh.output.mime.startsWith('text/plain'));

  // 9) 超长文本截断（>50 万字符）但产物完整
  const longText = '中文'.repeat(300_000); // 600k chars
  const zhLong = await processChineseTextTool.handler({ file: fileOf(longText, 'long.txt'), convert: 'none' }, makeCtx());
  const fullLen = fs.readFileSync(zhLong.output.file_path, 'utf8').length;
  check('长文本内联截断到 50 万字符且产物完整', zhLong.content.length === 500_000 && zhLong.content_truncated === true
    && fullLen > 500_000 && zhLong.output.base64 === undefined);

  // 10) URL 输入
  const fromUrl = await convertToMarkdownTool.handler({
    file: { url: 'https://cdn.example.com/doc.pdf', filename: 'from-url.pdf' },
  }, makeCtx({
    fetchUrlImpl: async (url) => ({ buffer: Buffer.from('%PDF-1.4 mock'), contentType: 'application/pdf', filename: 'doc.pdf', finalUrl: url }),
  }));
  check('convert_to_markdown 支持 URL 输入', fromUrl.input.source === 'url' && fromUrl.input.filename === 'from-url.pdf'
    && fromUrl.output.filename === 'from-url.md');

  // 11) 鉴权与访客模式
  const beforeAuth = mock.state.processingCalls;
  const noTok = await expectCode(() => convertToMarkdownTool.handler({ file: fileOf('x', 'a.txt') }, makeCtx({ token: '' })), 'AUTH_REQUIRED');
  check('未带令牌默认 AUTH_REQUIRED', noTok.ok, noTok.detail);
  const badTok = await expectCode(() => convertSubtitleTool.handler({ file: fileOf('x', 'a.srt') }, makeCtx({ token: 'bad-token' })), 'AUTH_INVALID');
  check('无效令牌 AUTH_INVALID 且不降级游客、不调用处理端点', badTok.ok && mock.state.processingCalls === beforeAuth, badTok.detail);
  const guestQuota = await getQuotaTool.handler({ capability: 'md' }, makeCtx({ token: '', allowGuest: true }));
  check('显式游客模式可查指定能力游客额度', guestQuota.capability === 'md' && guestQuota.identity === 'ip'
    && guestQuota.tier === 'guest' && guestQuota.limit === 10);
  const guestSub = await convertSubtitleTool.handler({ file: fileOf('x', 'a.srt') }, makeCtx({ token: '', allowGuest: true }));
  const lastGuestReq = mock.state.requests.filter((r) => r.path === '/sub/v1/convert').pop();
  check('显式游客模式可调用且不带 Authorization', guestSub.output.bytes > 0 && !lastGuestReq.headers.authorization);

  // 12) 额度与错误映射
  const qDoc = await getQuotaTool.handler({}, makeCtx());
  check('get_quota 默认 doc 且返回身份/额度/共享额度包', qDoc.capability === 'doc' && qDoc.identity === 'u'
    && qDoc.limit === 50 && qDoc.remaining === 48 && qDoc.quotaPack?.remaining === 7);
  const qTable = await getQuotaTool.handler({ capability: 'table' }, makeCtx());
  check('get_quota capability=table 返回对应能力额度', qTable.capability === 'table' && qTable.limit === 200
    && qTable.remaining === 198);
  mock.state.fail = { status: 429, body: { error: '今日免费额度已用完', capability: 'md', used: 50, limit: 50, action: 'recharge' } };
  const r429 = await expectCode(() => convertToMarkdownTool.handler({ file: fileOf('x', 'a.pdf') }, makeCtx()), 'QUOTA_EXCEEDED');
  check('上游 429 映射 QUOTA_EXCEEDED', r429.ok && r429.detail.includes('今日免费额度已用完'), r429.detail);
  for (const [status, code, label] of [
    [413, 'PAYLOAD_TOO_LARGE', '413 → PAYLOAD_TOO_LARGE'],
    [415, 'INVALID_PARAM', '415 → INVALID_PARAM'],
    [422, 'INVALID_PARAM', '422 → INVALID_PARAM'],
    [503, 'SERVICE_UNAVAILABLE', '503 → SERVICE_UNAVAILABLE'],
    [500, 'UPSTREAM_ERROR', '500 → UPSTREAM_ERROR'],
  ]) {
    mock.state.fail = { status, body: { ok: false, error: 'mock_failure', message: 'mock failure' } };
    const r = await expectCode(() => convertSubtitleTool.handler({ file: fileOf('x', 'a.srt') }, makeCtx()), code);
    check(`上游 ${label}`, r.ok, r.detail);
  }
  mock.state.fail = null;

  // 13) 产物 TTL / 签名下载
  const store = createArtifactStore({ namespace: 'docs-ttl-test', ttlMs: 1000, inlineMaxBytes: 0, exposeFilePath: false, secret: 'test-secret' });
  const a = store.put(Buffer.from('hello'), { mime: 'text/plain', filename: 'a.txt' }, { baseUrl: 'https://m.example' });
  const u = new URL(a.download_url);
  const exp = u.searchParams.get('exp');
  const sig = u.searchParams.get('sig');
  const rec = store.download(a.artifact_id, exp, sig);
  check('文档产物签名下载可用且带 TTL 字段', rec.bytes === 5 && a.ttl_seconds >= 1 && a.expires_at);
  const badSig = await expectCode(() => Promise.resolve().then(() => store.download(a.artifact_id, exp, '0'.repeat(64))), 'AUTH_INVALID');
  check('文档产物下载篡改签名被拒', badSig.ok, badSig.detail);
  await new Promise((r) => setTimeout(r, 1100));
  const expired = await expectCode(() => Promise.resolve().then(() => store.download(a.artifact_id, exp, sig)), 'INVALID_PARAM');
  check('文档产物过期后不可下载', expired.ok, expired.detail);
  store.close();
  void assert;
} catch (e) {
  check('单测未捕获异常', false, e?.stack || String(e));
} finally {
  await mock.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
