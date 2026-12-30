import { requestUrl } from 'obsidian';
import type { Transport } from './api';

/** 用 Obsidian 的 requestUrl 发请求：绕过 CORS 与 CSP，桌面与移动端通用。 */
export const obsidianTransport: Transport = async (req) => {
  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    contentType: req.contentType,
    throw: false,
  });
  return { status: res.status, text: res.text };
};
