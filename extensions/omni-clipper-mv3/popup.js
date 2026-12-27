import { buildClipPayloadFromDom } from './extractors.js';

const urlInput = document.getElementById('workbenchUrl');
const tokenInput = document.getElementById('token');
const out = document.getElementById('out');
const extOriginEl = document.getElementById('ext-origin');

if (extOriginEl && chrome?.runtime?.id) {
  extOriginEl.textContent = `扩展 Origin: chrome-extension://${chrome.runtime.id}`;
}

chrome.storage.local.get(['workbenchUrl', 'token']).then((cfg) => {
  if (cfg.workbenchUrl) urlInput.value = cfg.workbenchUrl;
  if (cfg.token) tokenInput.value = cfg.token;
});

document.getElementById('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    workbenchUrl: urlInput.value.trim(),
    token: tokenInput.value.trim(),
  });
  out.textContent = '配置已保存到本机扩展存储。';
});

function readVisiblePageDom() {
  const pickMeta = (name) =>
    document.querySelector(`meta[property="${name}"], meta[name="${name}"]`)?.getAttribute('content') || '';
  const images = [...document.querySelectorAll('img')]
    .map((img) => img.currentSrc || img.src)
    .filter((s) => s && /^https?:\/\//i.test(s))
    .slice(0, 12);
  const videos = [...document.querySelectorAll('video, video source')]
    .map((v) => v.currentSrc || v.src)
    .filter((s) => s && /^https?:\/\//i.test(s))
    .slice(0, 4);
  const mainEl = document.querySelector('article, main, [role="main"]') || document.body;
  const text = (mainEl?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 20000);
  return {
    pageUrl: location.href,
    title: pickMeta('og:title') || document.title || '',
    text: text || pickMeta('og:description') || pickMeta('description') || '',
    author: pickMeta('author') || '',
    coverUrl: pickMeta('og:image') || '',
    images,
    videos,
    capturedAt: new Date().toISOString(),
  };
}

document.getElementById('clip').addEventListener('click', async () => {
  out.textContent = '正在只读提取当前标签页可见内容...';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('未找到活动标签页');
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readVisiblePageDom,
    });
    const payload = buildClipPayloadFromDom(result);
    const resp = await chrome.runtime.sendMessage({
      type: 'OMNI_CLIP_SUBMIT',
      payload,
    });
    out.textContent = JSON.stringify(resp, null, 2);
  } catch (err) {
    out.textContent = `剪藏失败: ${err?.message || err}`;
  }
});
