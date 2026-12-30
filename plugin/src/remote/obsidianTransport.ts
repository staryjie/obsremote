import { requestUrl } from 'obsidian';
import type { BinaryTransport, Transport } from './api';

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

/** 二进制通道：密文块的 PUT / GET / HEAD 用 arrayBuffer 收发。 */
export const obsidianBinaryTransport: BinaryTransport = async (req) => {
  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    contentType: req.body ? 'application/octet-stream' : undefined,
    throw: false,
  });
  const raw = res.headers?.['Content-Length'] ?? res.headers?.['content-length'];
  const contentLength = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined;
  return { status: res.status, bytes: res.arrayBuffer, contentLength };
};
