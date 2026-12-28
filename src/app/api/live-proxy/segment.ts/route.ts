import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'edge';

// 直播中转代理：索尼电视播放器直连 cdn.adultiptv.net / media.fastcdnnet.com
// 转圈后找不到，手机可播。经 ptv 域名中转，电视只连 ptv。
// 白名单只允许这两个域名，防开放代理滥用。
const ALLOWED_HOSTS = new Set(['cdn.adultiptv.net', 'media.fastcdnnet.com']);

function parseTarget(raw: string | null): URL | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!ALLOWED_HOSTS.has(url.hostname)) return null;
  return url;
}

// 带后缀路径 + 绝对地址：电视播放器靠后缀推断类型，相对地址解析也不可靠。
function proxyUrl(absolute: string): string {
  const isList = new URL(absolute).pathname.endsWith('.m3u8');
  const path = isList ? 'playlist.m3u8' : 'segment.ts';
  return `https://ptv.starmooncn.com/api/live-proxy/${path}?u=${encodeURIComponent(absolute)}`;
}

// 把播放列表里的分片/子清单/密钥地址重写为代理地址。
// 相对地址先按目标 URL 解析；白名单外地址原样保留。
function rewritePlaylist(text: string, target: URL): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // #EXT-X-KEY / #EXT-X-MAP 等标签里的 URI="..."
        return line.replace(/URI="([^"]+)"/g, (m, uri: string) => {
          try {
            const abs = new URL(uri, target);
            return ALLOWED_HOSTS.has(abs.hostname)
              ? `URI="${proxyUrl(abs.toString())}"`
              : m;
          } catch {
            return m;
          }
        });
      }
      try {
        const abs = new URL(trimmed, target);
        return ALLOWED_HOSTS.has(abs.hostname) ? proxyUrl(abs.toString()) : line;
      } catch {
        return line;
      }
    })
    .join('\n');
}

async function handle(req: NextRequest): Promise<NextResponse> {
  const target = parseTarget(req.nextUrl.searchParams.get('u'));
  if (!target) {
    return NextResponse.json({ error: 'forbidden target' }, { status: 403 });
  }

  const headers: Record<string, string> = {
    'User-Agent':
      req.headers.get('user-agent') ||
      'Mozilla/5.0 (Linux; Android 12; TV) AppleWebKit/537.36',
    Accept: '*/*',
  };
  const range = req.headers.get('range');
  if (range) headers.Range = range;

  let upstream: Response;
  try {
    upstream = await fetch(target.toString(), {
      method: req.method,
      headers,
      redirect: 'follow',
    });
  } catch {
    return NextResponse.json({ error: 'upstream fetch failed' }, { status: 502 });
  }

  const contentType = upstream.headers.get('content-type') || '';
  const isPlaylist =
    contentType.includes('mpegurl') ||
    contentType.includes('m3u') ||
    target.pathname.endsWith('.m3u8');

  if (isPlaylist && upstream.ok && req.method === 'GET') {
    const text = await upstream.text();
    return new NextResponse(rewritePlaylist(text, target), {
      status: upstream.status,
      headers: {
        'Content-Type': contentType || 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  const respHeaders: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
  };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(h);
    if (v) respHeaders[h] = v;
  }
  respHeaders['Cache-Control'] = isPlaylist ? 'no-store' : 'public, max-age=60';

  return new NextResponse(req.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: respHeaders,
  });
}

export async function GET(req: NextRequest) {
  return handle(req);
}

export async function HEAD(req: NextRequest) {
  return handle(req);
}
