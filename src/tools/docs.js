// 文档 MCP 工具：调用 02 现有 /doc/v1/convert、/md/v1/convert、/table/v1/convert、/sub/v1/convert、/zh/v1/process
// 与各自只读 /api/<cap>-gate/quota。输入文件统一支持公网/OSS URL 或 Base64；非文件文本结果同时内联并落 TTL 产物。
import { z } from 'zod';
import { ToolError } from '../lib/errors.js';

const MB = 1024 * 1024;
const MAX_DOC_BYTES = 16 * MB;
const MAX_MD_BYTES = 20 * MB;
const MAX_TABLE_BYTES = 5 * MB;
const MAX_SUB_BYTES = 2 * MB;
const MAX_ZH_BYTES = 2 * MB;
const INLINE_TEXT_MAX = 500_000;

const CAPS = ['doc', 'md', 'table', 'sub', 'zh'];
const DOC_INPUT_FORMATS = ['', 'markdown', 'html', 'docx', 'odt', 'epub', 'latex', 'rst', 'org', 'rtf', 'csv', 'pptx', 'xlsx'];
const DOC_OUTPUT_FORMATS = ['pdf', 'docx', 'html', 'gfm', 'epub', 'odt', 'rtf', 'latex', 'plain'];
const DOC_EXTS = { pdf: 'pdf', docx: 'docx', html: 'html', gfm: 'md', epub: 'epub', odt: 'odt', rtf: 'rtf', latex: 'tex', plain: 'txt' };
const DOC_MIMES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  html: 'text/html; charset=utf-8',
  gfm: 'text/markdown; charset=utf-8',
  epub: 'application/epub+zip',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf',
  latex: 'text/plain; charset=utf-8',
  plain: 'text/plain; charset=utf-8',
};
const TABLE_IN_FORMATS = ['auto', 'csv', 'tsv', 'json', 'xlsx', 'md'];
const TABLE_OUT_FORMATS = ['csv', 'tsv', 'json', 'xlsx', 'md'];
const TABLE_MIMES = {
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  json: 'application/json; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  md: 'text/markdown; charset=utf-8',
};
const SUB_FORMATS = ['auto', 'srt', 'vtt', 'ass', 'lrc', 'txt'];
const SUB_OUT_FORMATS = ['srt', 'vtt', 'ass', 'lrc', 'txt'];
const ZH_CONVERTS = [
  'none', 'cn2t', 'cn2tw', 'cn2twp', 'cn2hk', 'cn2hkp', 't2cn', 'tw2cn', 'twp2cn',
  'hk2cn', 'hkp2cn', 't2tw', 't2hk', 'tw2t', 'hk2t',
];
const ZH_PUNCT = ['keep', 'cn', 'en'];

const fileJson = {
  type: 'object',
  description: '输入文件：公网 URL / 带签名的 OSS URL（url），或 Base64 / Data URL（base64）；二选一',
  properties: {
    url: { type: 'string', format: 'uri', description: '公网 http(s) URL 或 OSS 签名 URL（服务端拉取，已做 SSRF 防护）' },
    base64: { type: 'string', description: 'Base64 或 data:<mime>;base64,...（小文件直接传）' },
    filename: { type: 'string', maxLength: 120, description: '可选文件名（建议带正确扩展名，供格式识别/产物命名）' },
  },
  additionalProperties: false,
};

const fileZod = z.object({
  url: z.string().url().optional(),
  base64: z.string().min(1).optional(),
  filename: z.string().max(120).optional(),
}).strict().refine((v) => !!v.url !== !!v.base64, {
  message: 'file.url 与 file.base64 必须且只能提供一个',
});

const fileOutput = {
  type: 'object',
  additionalProperties: true,
  properties: {
    artifact_id: { type: 'string' },
    filename: { type: 'string' },
    mime: { type: 'string' },
    bytes: { type: 'number' },
    sha256: { type: 'string' },
    expires_at: { type: 'string' },
    download_url: { type: 'string' },
    file_path: { type: 'string' },
    base64: { type: 'string' },
  },
};

const ACTION_ANN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

function inputMeta(input) {
  return {
    filename: input.filename,
    bytes: input.bytes,
    source: input.source,
    ...(input.finalUrl ? { url: input.finalUrl } : {}),
  };
}

function baseName(name, fallback = 'document') {
  const n = String(name || fallback);
  const i = n.lastIndexOf('.');
  const stem = i > 0 ? n.slice(0, i) : n;
  return (stem || fallback).replace(/[^\w.-]+/g, '_').slice(0, 80) || fallback;
}

function ensureFilenameExt(input, defaultExt) {
  if (/\.[A-Za-z0-9]+$/.test(input.filename)) return input;
  return { ...input, filename: `${input.filename}.${defaultExt}` };
}

function qs(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

function rawPost(ctx, cap, path, buffer, contentType = 'application/octet-stream', timeoutMs = 120_000) {
  return ctx.api.request(cap, path, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: buffer,
    timeoutMs,
  });
}

function ensureJsonOk(res) {
  if (!res.json || typeof res.json !== 'object') {
    throw new ToolError('UPSTREAM_ERROR', '上游返回格式异常（非 JSON）');
  }
  if (res.json.ok === false) {
    throw new ToolError('UPSTREAM_ERROR', String(res.json.message || res.json.error || '上游处理失败').slice(0, 300));
  }
  return res.json;
}

function truncateInline(text, key) {
  const s = String(text ?? '');
  if (s.length <= INLINE_TEXT_MAX) return { [key]: s, [`${key}_truncated`]: false };
  return { [key]: s.slice(0, INLINE_TEXT_MAX), [`${key}_truncated`]: true };
}

function compactNumbers(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
  return out;
}

export const convertDocumentTool = {
  name: 'convert_document',
  title: '文档格式互转（含导出 PDF）',
  description: '轻量文档格式互转：Markdown/HTML/Word(docx)/ODT/EPUB/LaTeX/RST/Org/RTF/CSV/PPTX/XLSX 转为 PDF/DOCX/HTML/Markdown(gfm)/EPUB/ODT/RTF/LaTeX/纯文本；内置 PDF 排版引擎，中文可正常提取，不承诺 Word 原版排版保真。输入支持公网/OSS URL 或 Base64（≤16MB）；输出带 TTL 产物。消耗 1 次文档转换日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      from: { type: 'string', enum: DOC_INPUT_FORMATS, description: '输入格式；省略或空字符串表示按内容自动识别' },
      to: { type: 'string', enum: DOC_OUTPUT_FORMATS, default: 'pdf', description: '输出格式' },
      standalone: { type: 'boolean', default: false, description: '仅 to=html 时有效：输出完整独立 HTML 文档' },
    },
    required: ['file', 'to'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      input: { type: 'object', additionalProperties: true },
      options: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({
    file: fileZod,
    from: z.enum(DOC_INPUT_FORMATS).optional(),
    to: z.enum(DOC_OUTPUT_FORMATS),
    standalone: z.boolean().optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = await ctx.resolveFile(args.file, MAX_DOC_BYTES, 'bin');
    const path = `/doc/v1/convert${qs({
      from: args.from || undefined,
      to: args.to,
      standalone: args.to === 'html' && args.standalone ? '1' : undefined,
    })}`;
    const res = await rawPost(ctx, 'doc', path, input.buffer, 'application/octet-stream', 120_000);
    let buffer = res.buffer;
    const contentType = String(res.contentType || '').split(';')[0].trim().toLowerCase();
    if (contentType.includes('json') || contentType.startsWith('text/plain')) {
      let j = null;
      try { j = JSON.parse(buffer.toString('utf8')); } catch { /* binary/text body */ }
      if (j && (j.error || j.message) && j.ok !== true) {
        throw new ToolError('UPSTREAM_ERROR', String(j.message || j.error).slice(0, 300));
      }
      if (j && j.content && typeof j.content === 'string') buffer = Buffer.from(j.content, 'utf8');
    }
    const ext = DOC_EXTS[args.to];
    const mime = DOC_MIMES[args.to] || res.contentType || 'application/octet-stream';
    const output = ctx.deliver(buffer, { mime, filename: `${baseName(input.filename, 'document')}.${ext}` });
    return {
      tool: 'convert_document',
      input: inputMeta(input),
      options: { from: args.from || 'auto', to: args.to, standalone: args.to === 'html' && !!args.standalone },
      output,
    };
  },
};

export const convertToMarkdownTool = {
  name: 'convert_to_markdown',
  title: '文档转 Markdown',
  description: '把 PDF / Word(docx) / PowerPoint(pptx) / Excel(xlsx/xls) / CSV / HTML / EPUB / Markdown / TXT / JSON / XML / ipynb / msg 转为 Markdown（只提取文字层，不做 OCR、不接 URL、不调 LLM）。输入支持公网/OSS URL 或 Base64（≤20MB）；返回 markdown 文本（超 50 万字符截断并标注）与带 TTL 的 .md 产物。消耗 1 次转 Markdown 日额度。',
  inputSchema: {
    type: 'object',
    properties: { file: fileJson },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      input: { type: 'object', additionalProperties: true },
      markdown: { type: 'string' },
      markdown_truncated: { type: 'boolean' },
      title: { type: 'string' },
      chars: { type: 'number' },
      output: fileOutput,
    },
  },
  zodSchema: z.object({ file: fileZod }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const resolved = ensureFilenameExt(await ctx.resolveFile(args.file, MAX_MD_BYTES, 'md'), 'md');
    const res = await rawPost(ctx, 'md', `/md/v1/convert${qs({ filename: resolved.filename })}`, resolved.buffer, 'application/octet-stream', 90_000);
    const data = ensureJsonOk(res);
    const markdown = String(data.markdown ?? '');
    const output = ctx.deliver(Buffer.from(markdown, 'utf8'), {
      mime: 'text/markdown; charset=utf-8',
      filename: `${baseName(resolved.filename, 'document')}.md`,
    });
    return {
      tool: 'convert_to_markdown',
      input: inputMeta(resolved),
      ...truncateInline(markdown, 'markdown'),
      title: String(data.title || ''),
      chars: data.chars ?? markdown.length,
      input_bytes: data.inputBytes ?? resolved.bytes,
      output_bytes: data.outputBytes ?? Buffer.byteLength(markdown, 'utf8'),
      extension: data.extension || '',
      duration_ms: data.durationMs ?? null,
      output,
    };
  },
};

export const convertTableTool = {
  name: 'convert_table',
  title: '表格格式转换（CSV/TSV/JSON/XLSX/Markdown）',
  description: 'CSV / TSV / JSON / Excel(.xlsx) / Markdown 表格互转，可选表头、BOM、工作表选择与输出工作表名；上限单文件 5MB、5000 行、40 列、10 万单元格。输入支持公网/OSS URL 或 Base64；文本结果同时内联并落 .csv/.tsv/.json/.md 产物，to=xlsx 落 .xlsx 二进制产物。消耗 1 次表格转换日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      from: { type: 'string', enum: TABLE_IN_FORMATS, default: 'auto', description: '输入格式；auto 按内容与扩展名识别' },
      to: { type: 'string', enum: TABLE_OUT_FORMATS, default: 'csv', description: '输出格式' },
      header: { type: 'boolean', default: true, description: '首行是否为表头' },
      sheet: { type: 'string', maxLength: 80, description: '输入为 xlsx 时选择的工作表名称' },
      sheet_name: { type: 'string', maxLength: 80, description: '输出为 xlsx 时使用的工作表名（默认 Sheet1）' },
      bom: { type: 'boolean', default: false, description: '输出 CSV/TSV 时是否加 UTF-8 BOM' },
    },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      input: { type: 'object', additionalProperties: true },
      content: { type: 'string' },
      content_truncated: { type: 'boolean' },
      options: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({
    file: fileZod,
    from: z.enum(TABLE_IN_FORMATS).optional(),
    to: z.enum(TABLE_OUT_FORMATS).optional(),
    header: z.boolean().optional(),
    sheet: z.string().max(80).optional(),
    sheet_name: z.string().max(80).optional(),
    bom: z.boolean().optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = await ctx.resolveFile(args.file, MAX_TABLE_BYTES, 'csv');
    const to = args.to || 'csv';
    const header = args.header ?? true;
    const bom = args.bom ?? false;
    const path = `/table/v1/convert${qs({
      filename: input.filename,
      from: args.from || 'auto',
      to,
      header: header ? '1' : '0',
      bom: bom ? '1' : '0',
      sheet: args.sheet?.trim() || undefined,
      sheetName: args.sheet_name?.trim() || undefined,
    })}`;
    const res = await rawPost(ctx, 'table', path, input.buffer, 'application/octet-stream', 60_000);
    const ct = String(res.contentType || '').toLowerCase();
    const isBinary = to === 'xlsx' || ct.includes('spreadsheetml') || (!ct.includes('json') && !res.json);
    const stem = baseName(input.filename, 'table');
    if (isBinary) {
      if (res.buffer.subarray(0, 64).toString('utf8').trimStart().startsWith('{')) {
        const j = ensureJsonOk(res);
        if (j.ok === false) throw new ToolError('UPSTREAM_ERROR', String(j.message || j.error || 'xlsx 生成失败').slice(0, 300));
      }
      const mime = res.contentType && !ct.includes('json') ? String(res.contentType).split(';')[0].trim() : TABLE_MIMES.xlsx;
      const output = ctx.deliver(res.buffer, { mime, filename: `${stem}.xlsx` });
      return {
        tool: 'convert_table',
        input: inputMeta(input),
        options: { from: args.from || 'auto', to: 'xlsx', header, bom, sheet: args.sheet || null, sheet_name: args.sheet_name || null },
        rows: Number(res.headers['x-table-rows'] ?? 0),
        total_rows: Number(res.headers['x-table-total-rows'] ?? 0),
        columns: Number(res.headers['x-table-columns'] ?? 0),
        input_bytes: Number(res.headers['x-table-input-bytes'] ?? input.bytes),
        output_bytes: Number(res.headers['x-table-output-bytes'] ?? res.buffer.length),
        sheet: decodeURIComponent(res.headers['x-table-sheet'] || args.sheet_name || 'Sheet1'),
        duration_ms: Number(res.headers['x-table-duration-ms'] ?? 0) || null,
        output,
      };
    }
    const data = ensureJsonOk(res);
    const finalTo = data.toFormat || to;
    const content = String(data.content ?? '');
    const output = ctx.deliver(Buffer.from(content, 'utf8'), {
      mime: TABLE_MIMES[finalTo] || 'text/plain; charset=utf-8',
      filename: `${stem}.${finalTo}`,
    });
    return {
      tool: 'convert_table',
      input: inputMeta(input),
      ...truncateInline(content, 'content'),
      options: { from: args.from || 'auto', to, header, bom, sheet: args.sheet || null, sheet_name: args.sheet_name || null },
      from_format: data.fromFormat || args.from || 'auto',
      to_format: finalTo,
      rows: data.rows ?? 0,
      data_rows: data.dataRows ?? 0,
      columns: data.columns ?? 0,
      input_bytes: data.inputBytes ?? input.bytes,
      output_bytes: data.outputBytes ?? Buffer.byteLength(content, 'utf8'),
      sheet_name: data.sheetName || null,
      sheet_count: data.sheetCount ?? null,
      duration_ms: data.durationMs ?? null,
      output,
    };
  },
};

export const convertSubtitleTool = {
  name: 'convert_subtitle',
  title: '字幕格式转换',
  description: 'SRT / VTT / ASS / LRC / TXT 字幕互转，可调整时间轴偏移（秒）、去样式、按显示宽度断行。输入支持公网/OSS URL 或 Base64（≤2MB）；返回 content 文本（超 50 万字符截断并标注）与带 TTL 的字幕产物。消耗 1 次字幕转换日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      from: { type: 'string', enum: SUB_FORMATS, default: 'auto', description: '输入字幕格式；auto 自动识别' },
      to: { type: 'string', enum: SUB_OUT_FORMATS, default: 'srt', description: '输出字幕格式' },
      offset: { type: 'number', minimum: -86400, maximum: 86400, default: 0, description: '时间轴偏移秒数（正数延后，负数提前）' },
      wrap: { type: 'integer', minimum: 0, maximum: 120, default: 0, description: '按最大显示宽度断行，0 表示不断行' },
      strip: { type: 'boolean', default: true, description: '是否去除字幕样式标签' },
    },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      input: { type: 'object', additionalProperties: true },
      content: { type: 'string' },
      content_truncated: { type: 'boolean' },
      options: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({
    file: fileZod,
    from: z.enum(SUB_FORMATS).optional(),
    to: z.enum(SUB_OUT_FORMATS).optional(),
    offset: z.number().min(-86400).max(86400).optional(),
    wrap: z.number().int().min(0).max(120).optional(),
    strip: z.boolean().optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = await ctx.resolveFile(args.file, MAX_SUB_BYTES, 'srt');
    const to = args.to || 'srt';
    const offset = args.offset ?? 0;
    const wrap = args.wrap ?? 0;
    const strip = args.strip ?? true;
    const path = `/sub/v1/convert${qs({
      filename: input.filename,
      from: args.from || 'auto',
      to,
      offset: String(offset),
      wrap: String(wrap),
      strip: strip ? '1' : '0',
    })}`;
    const res = await rawPost(ctx, 'sub', path, input.buffer, 'application/octet-stream', 60_000);
    const data = ensureJsonOk(res);
    const finalTo = data.toFormat || to;
    const content = String(data.content ?? '');
    const output = ctx.deliver(Buffer.from(content, 'utf8'), {
      mime: finalTo === 'vtt' ? 'text/vtt; charset=utf-8' : 'text/plain; charset=utf-8',
      filename: `${baseName(input.filename, 'subtitle')}.${finalTo}`,
    });
    return {
      tool: 'convert_subtitle',
      input: inputMeta(input),
      ...truncateInline(content, 'content'),
      options: { from: args.from || 'auto', to, offset, wrap, strip },
      from_format: data.fromFormat || args.from || 'auto',
      to_format: finalTo,
      cues: data.cues ?? 0,
      chars: data.chars ?? content.length,
      dropped: data.dropped ?? 0,
      input_bytes: data.inputBytes ?? input.bytes,
      output_bytes: data.outputBytes ?? Buffer.byteLength(content, 'utf8'),
      duration_ms: data.durationMs ?? null,
      output,
    };
  },
};

export const processChineseTextTool = {
  name: 'process_chinese_text',
  title: '简繁转换与中文文本清理',
  description: '支持简繁/台湾正体/香港繁体与地区词转换方向（none 表示仅清理）、全半角转换、标点规范化（keep/cn/en）、去首尾空白、去空行与去重，并返回文本统计。输入支持公网/OSS URL 或 Base64（≤2MB）；返回 content 文本（超 50 万字符截断并标注）与带 TTL 的 .txt 产物。消耗 1 次简繁转换日额度。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      convert: { type: 'string', enum: ZH_CONVERTS, default: 'none', description: '转换方向；none 仅做清理' },
      halfwidth: { type: 'boolean', default: false, description: '是否全角转半角' },
      punct: { type: 'string', enum: ZH_PUNCT, default: 'keep', description: '标点规范化：keep 保持 / cn 转中文标点 / en 转英文标点' },
      trim: { type: 'boolean', default: true, description: '是否去除每行首尾空白' },
      remove_empty: { type: 'boolean', default: false, description: '是否删除空行' },
      dedupe: { type: 'boolean', default: false, description: '是否按行去重' },
    },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      tool: { type: 'string' },
      input: { type: 'object', additionalProperties: true },
      content: { type: 'string' },
      content_truncated: { type: 'boolean' },
      stats: { type: 'object', additionalProperties: true },
      options: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({
    file: fileZod,
    convert: z.enum(ZH_CONVERTS).optional(),
    halfwidth: z.boolean().optional(),
    punct: z.enum(ZH_PUNCT).optional(),
    trim: z.boolean().optional(),
    remove_empty: z.boolean().optional(),
    dedupe: z.boolean().optional(),
  }).strict(),
  annotations: ACTION_ANN,
  async handler(args, ctx) {
    const input = await ctx.resolveFile(args.file, MAX_ZH_BYTES, 'txt');
    const convert = args.convert || 'none';
    const halfwidth = args.halfwidth ?? false;
    const punct = args.punct || 'keep';
    const trim = args.trim ?? true;
    const removeEmpty = args.remove_empty ?? false;
    const dedupe = args.dedupe ?? false;
    const path = `/zh/v1/process${qs({
      filename: input.filename,
      convert,
      halfwidth: halfwidth ? '1' : '0',
      punct,
      trim: trim ? '1' : '0',
      removeEmpty: removeEmpty ? '1' : '0',
      dedupe: dedupe ? '1' : '0',
    })}`;
    const res = await rawPost(ctx, 'zh', path, input.buffer, 'application/octet-stream', 60_000);
    const data = ensureJsonOk(res);
    const content = String(data.content ?? '');
    const output = ctx.deliver(Buffer.from(content, 'utf8'), {
      mime: 'text/plain; charset=utf-8',
      filename: `${baseName(input.filename, 'text')}.clean.txt`,
    });
    return {
      tool: 'process_chinese_text',
      input: inputMeta(input),
      ...truncateInline(content, 'content'),
      options: { convert, halfwidth, punct, trim, remove_empty: removeEmpty, dedupe },
      stats: data.stats && typeof data.stats === 'object' ? data.stats : {},
      chars: data.chars ?? content.length,
      input_bytes: data.inputBytes ?? input.bytes,
      output_bytes: data.outputBytes ?? Buffer.byteLength(content, 'utf8'),
      duration_ms: data.durationMs ?? null,
      output,
    };
  },
};

export const getQuotaTool = {
  name: 'get_quota',
  title: '查询文档类能力额度与共享额度包',
  description: '只读查询当前身份在指定文档能力的当日已用、剩余额度、账号档位与共享额度包余额。capability 可选 doc / md / table / sub / zh（默认 doc）。不消耗额度。',
  inputSchema: {
    type: 'object',
    properties: {
      capability: { type: 'string', enum: CAPS, default: 'doc', description: '能力：doc 文档转换 / md 转 Markdown / table 表格转换 / sub 字幕转换 / zh 简繁转换' },
    },
  },
  outputSchema: { type: 'object', additionalProperties: true },
  zodSchema: z.object({ capability: z.enum(CAPS).optional() }).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args, ctx) {
    const cap = args.capability || 'doc';
    const q = await ctx.api.quota(cap);
    return {
      capability: cap,
      identity: q.identity,
      tier: q.tier,
      used: q.used,
      limit: q.limit,
      remaining: q.remaining,
      quotaPack: q.quotaPack || null,
      packConfig: q.packConfig || null,
      resetAt: q.resetAt || null,
    };
  },
};

export const TOOLS = [
  convertDocumentTool,
  convertToMarkdownTool,
  convertTableTool,
  convertSubtitleTool,
  processChineseTextTool,
  getQuotaTool,
];
export const TOOL_COUNT = TOOLS.length;
