// 测试用 mock 文档上游（02 门卫额度 + /doc /md /table /sub /zh 端点）。只做离线契约校验。
import http from 'node:http';

export const PDF_BYTES = Buffer.from('%PDF-1.7\n%mock-doc\n%%EOF\n', 'ascii');
export const XLSX_BYTES = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]), Buffer.from('mock-xlsx')]);

export async function startMockDocsUpstream(opts = {}) {
  const state = {
    requests: [],
    quotaCalls: 0,
    processingCalls: 0,
    validTokens: opts.validTokens || ['good-token'],
    fail: null,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const tokenValid = state.validTokens.includes(token);
      const query = Object.fromEntries(url.searchParams.entries());
      state.requests.push({
        method: req.method,
        path: url.pathname,
        query,
        headers: { ...req.headers },
        body,
        tokenValid,
      });

      const json = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };
      const binary = (status, mime, buf, headers = {}) => {
        res.writeHead(status, { 'Content-Type': mime, 'Content-Length': String(buf.length), ...headers });
        res.end(buf);
      };

      if (req.method === 'GET' && /^\/api\/(doc|md|table|sub|zh)-gate\/quota$/.test(url.pathname)) {
        state.quotaCalls += 1;
        const cap = url.pathname.split('/')[2].replace('-gate', '');
        if (tokenValid) {
          return json(200, {
            success: true,
            identity: 'u',
            tier: cap === 'md' ? 'paid' : 'free',
            used: 2,
            limit: cap === 'table' ? 200 : 50,
            remaining: cap === 'table' ? 198 : 48,
            quotaPack: { remaining: 7 },
            packConfig: { credits: 1000, calls: 50, maxPacks: 100 },
            resetAt: '2026-12-24T00:00:00.000Z',
          });
        }
        return json(200, { success: true, identity: 'ip', tier: 'guest', used: 1, limit: 10, remaining: 9 });
      }

      const isProcessing = req.method === 'POST' && /^\/(doc|md|table|sub|zh)\/v1\//.test(url.pathname);
      if (isProcessing) {
        state.processingCalls += 1;
        if (state.fail) {
          if (state.fail.raw) {
            res.writeHead(state.fail.status, { 'Content-Type': state.fail.contentType || 'text/plain; charset=utf-8' });
            return res.end(state.fail.raw);
          }
          return json(state.fail.status, state.fail.body);
        }
      }

      if (req.method === 'POST' && url.pathname === '/doc/v1/convert') {
        const to = query.to || 'pdf';
        if (to === 'pdf') return binary(200, 'application/pdf', PDF_BYTES);
        if (to === 'html') return binary(200, 'text/html; charset=utf-8', Buffer.from(query.standalone === '1' ? '<html><body>Hi</body></html>' : '<h1>Hi</h1>'));
        if (to === 'gfm') return binary(200, 'text/markdown; charset=utf-8', Buffer.from('# Hi\n'));
        if (to === 'docx') return binary(200, 'application/octet-stream', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('docx')]));
        return binary(200, 'application/octet-stream', Buffer.from(`mock-${to}`));
      }
      if (req.method === 'POST' && url.pathname === '/md/v1/convert') {
        const filename = query.filename || '';
        if (!/\.(pdf|docx|pptx|xlsx|html|htm|md|csv|txt|json|xml|epub|ipynb|msg|xls|markdown)$/i.test(filename)) {
          return json(415, { ok: false, error: 'UNSUPPORTED_EXTENSION', message: `不支持的扩展名：${filename}` });
        }
        return json(200, {
          ok: true,
          markdown: '# Mock Title\n\nHello markdown\n',
          title: 'Mock Title',
          chars: 28,
          inputBytes: body.length,
          outputBytes: 28,
          extension: filename.split('.').pop().toLowerCase(),
          durationMs: 5,
          serviceMs: 6,
        });
      }
      if (req.method === 'POST' && url.pathname === '/table/v1/convert') {
        const to = query.to || 'csv';
        if (to === 'xlsx') {
          return binary(200, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', XLSX_BYTES, {
            'Content-Disposition': 'inline; filename="a.xlsx"',
            'X-Table-Format': 'xlsx',
            'X-Table-Rows': '2',
            'X-Table-Total-Rows': '3',
            'X-Table-Columns': '2',
            'X-Table-Input-Bytes': String(body.length),
            'X-Table-Output-Bytes': String(XLSX_BYTES.length),
            'X-Table-Sheet': encodeURIComponent(query.sheetName || 'Sheet1'),
            'X-Table-Duration-Ms': '7',
          });
        }
        const content = to === 'json' ? '[{"name":"a","n":"1"}]\n'
          : to === 'md' ? '| name | n |\n| --- | --- |\n| a | 1 |\n'
            : 'name,n\na,1\n';
        return json(200, {
          ok: true,
          service: 'tinyformats',
          fromFormat: query.from === 'auto' ? 'csv' : query.from,
          toFormat: to,
          header: query.header !== '0',
          rows: 2,
          dataRows: 1,
          columns: 2,
          inputBytes: body.length,
          outputBytes: Buffer.byteLength(content, 'utf8'),
          sheetName: null,
          sheetCount: null,
          binary: false,
          content,
          chars: content.length,
          durationMs: 3,
          serviceMs: 4,
        });
      }
      if (req.method === 'POST' && url.pathname === '/sub/v1/convert') {
        const to = query.to || 'srt';
        const content = to === 'vtt' ? 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n' : '1\n00:00:01,000 --> 00:00:02,000\nHello\n';
        return json(200, {
          ok: true,
          content,
          chars: content.length,
          cues: 1,
          dropped: 0,
          fromFormat: query.from === 'auto' ? 'srt' : query.from,
          toFormat: to,
          inputBytes: body.length,
          outputBytes: Buffer.byteLength(content, 'utf8'),
          options: { offsetSecs: Number(query.offset || 0), wrap: Number(query.wrap || 0), strip: query.strip !== '0' },
          durationMs: 2,
          serviceMs: 3,
        });
      }
      if (req.method === 'POST' && url.pathname === '/zh/v1/process') {
        const inputText = body.toString('utf8');
        const content = query.convert === 'cn2twp'
          ? '這是測試文本。\n'
          : (inputText.length > 100 ? inputText : '这是测试文本。\n');
        return json(200, {
          ok: true,
          content,
          stats: { chars: content.length, nonEmptyLines: 1, removedEmpty: 0, removedDuplicate: 0, linesBefore: 1, linesAfter: 1 },
          chars: content.length,
          fromFormat: 'txt',
          toFormat: 'txt',
          inputBytes: body.length,
          outputBytes: Buffer.byteLength(content, 'utf8'),
          options: { convert: query.convert || 'none', halfwidth: query.halfwidth === '1', punct: query.punct || 'keep', trim: query.trim !== '0', removeEmpty: query.removeEmpty === '1', dedupe: query.dedupe === '1' },
          durationMs: 2,
          serviceMs: 3,
        });
      }

      return json(404, { error: 'not found' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
