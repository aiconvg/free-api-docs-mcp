import {
  convertDocumentTool,
  convertToMarkdownTool,
  convertTableTool,
  convertSubtitleTool,
  processChineseTextTool,
  getQuotaTool,
} from './docs.js';

export {
  convertDocumentTool,
  convertToMarkdownTool,
  convertTableTool,
  convertSubtitleTool,
  processChineseTextTool,
  getQuotaTool,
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
