# free-api-docs-mcp

把 [free-api.aiconvg.xin](https://www.free-api.aiconvg.xin) 工具广场里的文档类能力封装为独立 MCP 服务：**文档格式互转（含导出 PDF）、文档转 Markdown、表格格式转换、字幕格式转换、简繁转换与中文文本清理**，并附带只读额度查询。

- **独立包**：不修改 02 网站、现有 `mcp_server/`（13 个 TTS/ASR/OCR 工具）或计费/门卫链路；已发布 npm 包 `free-api-docs-mcp`，同时提供托管 Streamable HTTP 端点 `https://www.free-api.aiconvg.xin/mcp/docs`。
- **两种传输**：`stdio`（默认）与 Streamable HTTP（`POST /mcp`，默认仅回环 `127.0.0.1:8424`）。
- **复用账号额度**：使用 02 网站登录 Bearer JWT 识别用户，共享网页日额度与共享额度包；**默认不降级为游客**。
- **统一文件输入**：公网/OSS 签名 URL 或 Base64/Data URL；URL 拉取内置 SSRF 防护；按工具限制输入大小（doc 16MB / md 20MB / table 5MB / sub 2MB / zh 2MB）。
- **统一产物**：每个处理结果都落 TTL 产物存储（文档/表格/字幕/文本输出同时内联文本，超过 50 万字符时截断并标注 `*_truncated`，完整内容在产物里）；HTTP 返回 HMAC 签名下载链接，stdio 返回本地 `file_path`（小文件内联 Base64）。
- **一次调用一个 JSON**：`content[0].text` 为纯 JSON，同时返回匹配的 `structuredContent`；失败返回 `isError: true` 与 `[错误码] 消息`。

## 工具（6 个）

| 工具 | 作用 | 上游端点 | 计费能力 |
|---|---|---|---|
| `convert_document` | Markdown/HTML/DOCX/ODT/EPUB/LaTeX/RST/Org/RTF/CSV/PPTX/XLSX → PDF/DOCX/HTML/Markdown/EPUB/ODT/RTF/LaTeX/纯文本 | `POST /doc/v1/convert` | `doc` |
| `convert_to_markdown` | PDF/Word/PPT/Excel/CSV/HTML/EPUB/TXT/JSON/XML/ipynb/msg → Markdown（只提取文字层，不 OCR） | `POST /md/v1/convert` | `md` |
| `convert_table` | CSV/TSV/JSON/XLSX/Markdown 表格互转（文本结果或二进制 xlsx） | `POST /table/v1/convert` | `table` |
| `convert_subtitle` | SRT/VTT/ASS/LRC/TXT 字幕互转、时间轴偏移、去样式、断行 | `POST /sub/v1/convert` | `sub` |
| `process_chinese_text` | 简繁/台湾正体/香港繁体（含地区词）转换、全半角、标点规范化、去空行、去重、字数统计 | `POST /zh/v1/process` | `zh` |
| `get_quota` | 只读查询指定文档能力的当日已用/剩余额度、账号档位与共享额度包余额 | `GET /api/{cap}-gate/quota` | 不计次 |

### 关键参数

- `convert_document`：`file`、`from`（省略或空字符串自动识别）、`to`（默认 `pdf`）、`standalone`（仅 `to=html` 时输出完整 HTML 文档）。
- `convert_to_markdown`：`file`（建议带正确扩展名）。只提取文档文字层，不做 OCR、不接 URL、不调 LLM；扫描件/图片型 PDF 请先用 PDF 工具或 OCR 能力。
- `convert_table`：`file`、`from`（`auto`/`csv`/`tsv`/`json`/`xlsx`/`md`）、`to`（`csv`/`tsv`/`json`/`xlsx`/`md`）、`header`（默认 `true`）、`sheet`（输入 xlsx 工作表名）、`sheet_name`（输出 xlsx 工作表名，默认 `Sheet1`）、`bom`（默认 `false`）。上限 5MB、5000 行、40 列、10 万单元格。
- `convert_subtitle`：`file`、`from`（`auto`/`srt`/`vtt`/`ass`/`lrc`/`txt`）、`to`（默认 `srt`）、`offset`（秒，默认 0，范围 ±86400）、`wrap`（显示宽度断行，0–120，默认 0）、`strip`（去样式，默认 `true`）。
- `process_chinese_text`：`file`、`convert`（`none`/`cn2t`/`cn2tw`/`cn2twp`/`cn2hk`/`cn2hkp`/`t2cn`/`tw2cn`/`twp2cn`/`hk2cn`/`hkp2cn`/`t2tw`/`t2hk`/`tw2t`/`hk2t`，默认 `none`）、`halfwidth`、`punct`（`keep`/`cn`/`en`）、`trim`（默认 `true`）、`remove_empty`、`dedupe`。
- `get_quota`：`capability`（`doc`/`md`/`table`/`sub`/`zh`，默认 `doc`）。

## 鉴权与额度

1. 令牌是 **02 网站登录后的 Bearer JWT**（浏览器登录 `https://www.free-api.aiconvg.xin` 后的登录令牌），不是单独的 API Key，也不是页面 Cookie。
2. 传递方式：
   - stdio：环境变量 `FREE_API_TOKEN`。
   - HTTP：请求头 `Authorization: Bearer <jwt>` 或 `X-Free-Api-Token: <jwt>`。
3. 每次工具调用前先只读请求 `GET /api/{cap}-gate/quota`，只有返回 `identity === "u"` 才继续；没有令牌返回 `AUTH_REQUIRED`，令牌无效/过期返回 `AUTH_INVALID`，**不会静默降级成游客**。注意网页版依赖 `/api/*-gate/session` 的 HttpOnly 签名 Cookie，本包不使用 Cookie，而是直接用 Bearer 调用门卫检查端点。
4. 仅本机自用且明确接受“所有调用共用出口 IP 游客额度”时，才可设置 `MCP_ALLOW_GUEST=1` 开启显式游客模式。
5. 与网页共享同一份日额度与共享额度包（当前参考：doc/md/table/sub/zh 均为游客 10 / 登录 50 / 付费 200；以 02 实际配置为准）。各能力额度独立计数（`doc`、`md`、`table`、`sub`、`zh` 各自一个能力键）；登录用户日额度用尽后由 02 自动扣共享额度包。
6. 门卫在请求入口计次，**上游处理失败（4xx/5xx/超时）通常不返还次数**；本地参数错误、SSRF 拦截等在请求上游前发生，不消耗额度。
7. 令牌只存在当前请求/进程内存，不写日志、不落盘、不出现在工具返回值中。

## 文件输入与安全边界

- `file.url`：仅 `http`/`https`，禁止内嵌账号密码；拒绝 `localhost`、`.local`、`.internal` 等主机名；DNS 解析全部地址并拒绝私网/回环/链路本地/保留/组播/云元数据地址；连接固定到已校验 IP 防 DNS rebinding；重定向逐跳复验，最多 3 跳；拉取超时 30 秒。
- `file.base64`：标准 Base64 或 `data:<mime>;base64,...`；同样受各工具输入上限约束。
- 文件名会清洗路径分隔符、控制字符和非法字符，限制长度。
- HTTP 服务默认只绑定 `127.0.0.1`；可选 `MCP_ALLOWED_ORIGINS` 做 Origin 白名单；令牌不写 access log。

## 产物与 TTL

- 默认产物 TTL `3600` 秒，可用 `MCP_ARTIFACT_TTL_SEC` 调整；过期后访问即拒绝并由定时器兜底删除文件。
- HTTP 模式：返回 `artifact_id`、`filename`、`mime`、`bytes`、`sha256`、`created_at`、`expires_at`、`download_url`（`GET /artifacts/:id/:filename?exp=<ms>&sig=<hmac>`，篡改签名返回 403，过期/不存在返回 404）。
- stdio 模式：返回 `file_path`；产物 ≤`MCP_INLINE_MAX_BYTES`（默认 262144 字节）时同时返回 `base64`。
- 产物目录：`MCP_ARTIFACT_DIR`，默认系统临时目录下 `free-api-mcp-artifacts/free-api-docs`，目录权限 0700、文件权限 0600。产物是临时文件，不承诺长期保存。
- 文本类结果：除 `output` 外还内联 `markdown` / `content`；超过 50 万字符时截断并返回 `markdown_truncated` / `content_truncated: true`，完整内容以产物文件为准。

## 快速开始

### 方式 A：stdio（推荐）

```bash
cd docs_mcp
npm install
npm run verify

FREE_API_TOKEN='<02 网站登录 Bearer JWT>' node src/index.js
```

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "free-api-docs": {
      "command": "npx",
      "args": ["-y", "free-api-docs-mcp"],
      "env": {
        "MCP_TRANSPORT": "stdio",
        "FREE_API_TOKEN": "<02 网站登录 Bearer JWT>",
        "LOG_LEVEL": "error"
      }
    }
  }
}
```

> 已在 npm 发布为 `free-api-docs-mcp@0.1.0`，可直接用 `npx -y free-api-docs-mcp@0.1.0` 启动；本地开发也可用 `node src/index.js`。

### 方式 B：Streamable HTTP

```bash
cd docs_mcp
MCP_TRANSPORT=http MCP_HTTP_HOST=127.0.0.1 MCP_HTTP_PORT=8424 \
  FREE_API_BASE_URL=https://www.free-api.aiconvg.xin node src/index.js

curl -s http://127.0.0.1:8424/healthz
```

HTTP 端点：托管地址 `https://www.free-api.aiconvg.xin/mcp/docs`；本地为 `POST /mcp`（Streamable HTTP，JSON 响应）、`GET /healthz`、`GET /version`、`GET /artifacts/:id/:filename`。`GET /mcp` 返回 405 + `Allow: POST`；`/sse` 返回 404。自托管对外暴露必须放在 HTTPS 反向代理后；本包源码不改生产 nginx。

## 环境变量

见 `.env.example`。关键项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `stdio` 或 `http` |
| `FREE_API_TOKEN` | 空 | stdio 模式令牌；空则默认拒绝 |
| `FREE_API_BASE_URL` | `https://www.free-api.aiconvg.xin` | 上游基地址（本地调试可指向 mock） |
| `MCP_ALLOW_GUEST` | 关闭 | 设为 `1` 显式允许本机游客模式 |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `8424` | HTTP 监听地址与端口 |
| `MCP_PUBLIC_BASE_URL` | 自动取请求 Host | 反代下应设为外部可达根地址，供产物下载链接拼接 |
| `MCP_ARTIFACT_TTL_SEC` | `3600` | 产物有效期（秒） |
| `MCP_ARTIFACT_DIR` | 系统临时目录 | 产物落盘目录 |
| `MCP_INLINE_MAX_BYTES` | stdio `262144` / http `0` | stdio 内联 Base64 上限 |
| `MCP_JSON_LIMIT` | `32mb` | HTTP JSON 请求体上限（Base64 输入用） |
| `MCP_ALLOWED_ORIGINS` | 空（不校验） | 可选 Origin 白名单，支持 `https://*.example.com` |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent`；日志只走 stderr |

## 错误码

| 错误码 | 含义 |
|---|---|
| `AUTH_REQUIRED` | 未提供令牌且未显式开启游客模式 |
| `AUTH_INVALID` | 令牌无效/过期，或产物下载签名无效 |
| `QUOTA_EXCEEDED` | 上游 429：日额度与共享额度包已用尽 |
| `PAYLOAD_TOO_LARGE` | 输入文件/请求体超过上限或上游 413 |
| `INVALID_PARAM` | 入参校验失败、不支持的格式/扩展名、解析失败、产物不存在或已过期 |
| `URL_NOT_ALLOWED` | URL 协议/主机名/解析地址被 SSRF 策略拒绝 |
| `FILE_FETCH_FAILED` | 公网文件下载失败、重定向过多或 DNS 解析失败 |
| `SERVICE_UNAVAILABLE` | 上游超时（含 504）/网络不可达/503 |
| `UPSTREAM_ERROR` | 上游 5xx 或响应格式异常 |
| `CONFIG_ERROR` | `FREE_API_BASE_URL` 配置不合法 |

## 边界与未包含能力

- **`doc` 仅封装 `/doc/v1/convert`**：Weavon 的 `diff` / `chunk` / `lint` 端点未出现在当前网页契约和本包工具中，需求未验证前不暴露。
- **不做 OCR**：`convert_to_markdown` 只提取文字层；扫描件 PDF/图片需先用 OCR 能力。文档转换也不替代 PDF 工具箱（压缩/合并/拆分/OCR 继续走 PDF MCP 或网页）。
- **不代持页面 Cookie**：只接受登录 Bearer JWT；不读取、不转发 `/api/*-gate/session` Cookie，也不接收页面 Cookie。
- **不改生产**：源码不修改 02 门卫/nginx/计费、不修改现有 `mcp_server/`；托管实例由项目方维护。
- 同步接口边界：上游超时 doc/table/sub/zh 60–120s、md 90s；大文件/复杂 Office 文档可能转换慢或排版有差异（Weavon 不承诺 Word 原版排版保真）。

## 配套 Skill

`skill/free-api-docs/SKILL.md`：面向 Agent 的工具选择、鉴权前提与调用示例。

## 验证

```bash
npm run verify
```

离线执行 4 步：语法检查 → 文档单测（40 项，mock 上游：5 类端点参数与产物契约、xlsx 二进制头、超长文本截断、SSRF、鉴权 fail-closed、错误映射、TTL 签名下载）→ stdio MCP 冒烟 → Streamable HTTP 冒烟。结果写入 `verify-results/latest.json`（已 gitignore）。

另对真实上游服务（本机测试隧道）核对过 Weavon `POST /v1/convert`（pdf/html/gfm 响应头）、MarkItDown `/healthz` 与 TinyFormats `/table/v1/convert to=xlsx` 响应头/X-Table-* 字段。

## License

MIT
