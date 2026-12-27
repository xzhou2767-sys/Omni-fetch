// Pure DOM snapshot -> ClipPayloadV1 mapper (safe to import in Node tests and extension popup).
// Never reads document.cookie, localStorage, or sessionStorage.

export function detectPlatform(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host.includes('bilibili')) return 'bilibili';
  if (host.includes('youtube') || host === 'youtu.be') return 'youtube';
  if (host === 'x.com' || host.endsWith('.x.com') || host.includes('twitter')) return 'x';
  if (host.includes('reddit')) return 'reddit';
  if (host.includes('instagram')) return 'instagram';
  if (host.includes('xiaohongshu')) return 'xiaohongshu';
  if (host.includes('douyin')) return 'douyin';
  if (host.includes('zhihu')) return 'zhihu';
  return 'generic';
}

export function buildClipPayloadFromDom(snapshot) {
  const pageUrl = String(snapshot?.pageUrl || '');
  let hostname = '';
  try {
    hostname = new URL(pageUrl).hostname;
  } catch {
    hostname = '';
  }
  const platform = snapshot?.platform || detectPlatform(hostname);
  const images = Array.isArray(snapshot?.images)
    ? snapshot.images.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)).slice(0, 12)
    : [];
  const videos = Array.isArray(snapshot?.videos)
    ? snapshot.videos
        .filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
        .slice(0, 4)
        .map((url) => ({ url, kind: 'dom' }))
    : [];

  const title = typeof snapshot?.title === 'string' ? snapshot.title.trim().slice(0, 2000) : '';
  const text = typeof snapshot?.text === 'string' ? snapshot.text.trim().slice(0, 50000) : '';
  const author = typeof snapshot?.author === 'string' ? snapshot.author.trim().slice(0, 500) : '';
  const coverUrl = typeof snapshot?.coverUrl === 'string' && /^https?:\/\//i.test(snapshot.coverUrl)
    ? snapshot.coverUrl
    : images[0];

  return {
    version: 1,
    platform,
    pageUrl,
    capturedAt: snapshot?.capturedAt || new Date().toISOString(),
    captureKind: 'dom',
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(author ? { author } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(images.length || videos.length
      ? {
          mediaSources: {
            ...(images.length ? { images } : {}),
            ...(videos.length ? { videos } : {}),
          },
        }
      : {}),
  };
}
