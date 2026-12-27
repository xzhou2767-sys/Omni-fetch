'use strict';
const $ = id => document.getElementById(id), state = { batches: [], batch: null, item: null, preview: null, asr: null, images: [], imageIndex: 0, viewEpoch: 0 };
const params = new URLSearchParams(location.hash.slice(1)), token = params.get('token');
history.replaceState(null, '', location.pathname);
async function api(path, body, headers = {}) { const r = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); const value = await r.json(); if (!r.ok || value.ok === false)
    throw Error([value.message ?? '本地工作台请求失败', value.hint].filter(Boolean).join('；')); return value; }
const query = ref => new URLSearchParams(ref).toString();
const selectedRequest = () => ({ ...state.item.ref, batchId: state.batch.id, itemKey: state.item.key });
const sequences = { preview: 0, frame: 0, asr: 0 };
const ownsView = epoch => epoch === state.viewEpoch;
const beginRequest = kind => ({ epoch: state.viewEpoch, sequence: ++sequences[kind], request: selectedRequest() });
const ownsRequest = (ticket, kind) => ownsView(ticket.epoch) && ticket.sequence === sequences[kind];
function requestError(ticket, kind, error) { if (ownsRequest(ticket, kind)) message(error); }
let contextWrites = Promise.resolve(), precisionURL;
function queueContext(snapshot, epoch) {
    // Preserve order: old write settles, then clear, then the new selection.
    const write = contextWrites.then(() => api('/api/context', snapshot));
    contextWrites = write.catch(() => {});
    return write.catch(error => { if (ownsView(epoch)) message(error); });
}
function releasePrecision() {
    if (precisionURL) URL.revokeObjectURL(precisionURL);
    precisionURL = undefined;
}
function clearSelection() {
    state.viewEpoch++;
    state.item = null; state.preview = null; state.images = []; state.imageIndex = 0;
    $('player').pause(); $('player').removeAttribute('src'); $('player').load(); $('player').hidden = true;
    releasePrecision();
    for (const id of ['overview', 'precision', 'large-image']) { $(id).removeAttribute('src'); if (id !== 'large-image') $(id).hidden = true; }
    if ($('lightbox').open) $('lightbox').close();
    for (const id of ['title', 'body', 'body-state', 'author', 'item-meta', 'error', 'dl-status', 'dl-path']) $(id).textContent = '';
    for (const id of ['images', 'comments', 'frame-buttons', 'subtitles']) $(id).replaceChildren();
    $('detail').hidden = true; $('video-area').hidden = true; $('download-area').hidden = true; $('empty').hidden = false;
    for (const id of ['dl-video', 'dl-image', 'dl-images', 'dl-cover', 'dl-comment-image', 'dl-cancel']) { $(id).hidden = true; $(id).disabled = false; }
    $('prepare').hidden = false; $('prepare').disabled = false;
    $('read-frame').disabled = false; $('frame-seconds').value = '0';
    $('asr').disabled = false; $('asr').hidden = !state.asr?.configured;
    $('video-status').textContent = '未准备预览；点击后按需取得低清流。';
}
function batchMeta() {
    $('batch-meta').textContent = state.batch ? state.batch.platform + ' · ' + state.batch.operation + ' · ' + state.batch.items.length + ' 条 · ' + state.batch.identity : '';
}
function showBatch(batch, itemKey) {
    state.batch = batch ?? null; $('batch').value = batch?.id ?? ''; batchMeta(); showAnalysis(batch);
    const item = batch?.items.find(item => item.key === itemKey) ?? batch?.items[0];
    if (item) { void select(item); return; }
    clearSelection(); list(); $('empty').hidden = Boolean(batch?.analysis);
    void queueContext({ clear: true }, state.viewEpoch);
}

function node(tag, text, className) { const n = document.createElement(tag); if (text !== undefined)
    n.textContent = text; if (className)
    n.className = className; return n; }
function message(e) { $('error').textContent = e.message ?? String(e); }
function type(item) { return item.type === 'comment' ? 'comment' : item.type === 'other' ? 'other' : item.video ? 'video' : item.type === 'image' || item.images.length || item.missingImages ? 'image' : 'text'; }
function list() { const box = $('items'); box.replaceChildren(); if (!state.batch)
    return; const filter = $('filter').value; state.batch.items.forEach((item, i) => { if (filter !== 'all' && type(item) !== filter)
    return; const button = node('button', `${i + 1} · ${item.title ?? item.text?.slice(0, 60) ?? item.ref.id}`, 'item'); button.dataset.key = item.key; button.setAttribute('aria-current', String(state.item?.key === item.key)); button.onclick = () => { void select(item); }; box.append(button); }); }
function saveContext(epoch = state.viewEpoch) {
    if (!ownsView(epoch) || !state.batch || !state.item) return Promise.resolve();
    return queueContext({ batchId: state.batch.id, itemKey: state.item.key, playbackSeconds: $('player').currentTime || 0 }, epoch);
}
function showAnalysis(batch) {
    const box = $('analysis');
    box.replaceChildren();
    box.hidden = !batch?.analysis;
    if (!batch?.analysis)
        return;
    const analysis = batch.analysis;
    box.append(node('h2', '去重分组与推广辨别 · 显式派生结果'));
    for (const group of [...(analysis.duplicates ?? []), ...(analysis.suspected ?? [])]) {
        const section = node('section');
        section.append(node('h3', `${group.confirmed ? '已确认重复' : '疑似重复'} · ${group.observedCount} 次 · ${group.folded ? '派生视图折叠' : '保留原项'}`));
        section.append(node('p', (group.matchBasis ?? group.signals ?? []).join(' · '), 'muted'));
        for (const member of group.members ?? []) {
            const ref = { platform: member.platform, id: member.id }, button = node('button', `跳回 ${ref.platform} · ${ref.id}`);
            button.onclick = () => { const matches = []; for (const batch of state.batches) {
                if (batch.platform !== ref.platform || batch.account !== (member.account ?? 'default') || member.source?.batchId && member.source.batchId !== batch.id)
                    continue;
                batch.items.forEach((item, index) => { if (item.ref.platform === ref.platform && item.ref.id === ref.id && (member.source?.batchPosition === undefined || member.source.batchPosition === (item.position ?? index)))
                    matches.push({ batch, item }); });
            } if (matches.length !== 1) {
                message(Error(matches.length ? '存在多个原始版本，请按原批次和位置选择成员。' : '原始成员不在最近索引；请按派生回执中的原批次引用精读。'));
                return;
            } showBatch(matches[0].batch, matches[0].item.key); };
            section.append(button);
        }
        box.append(section);
    }
    const categories = { 'platform-declared-promotion': '平台明确标记推广', 'content-supported-promotion': '内容支持的推广判断', unknown: '推广证据不足 / 未知' };
    for (const promotion of analysis.promotions ?? []) {
        const row = node('p', `${promotion.platform} · ${promotion.id} · ${categories[promotion.category] ?? promotion.category} · ${promotion.source === 'platform-fact' ? '平台事实' : '系统推断'} · ${(promotion.basis ?? []).join(' / ')}`, 'promotion');
        row.dataset.category = promotion.category;
        box.append(row);
    }
    const details = node('details');
    details.append(node('summary', '完整派生回执（本地）'), node('pre', JSON.stringify(analysis, null, 2)));
    box.append(details);
}
async function select(item) {
    clearSelection(); state.item = item;
    const epoch = state.viewEpoch;
    // Reserve before context await so later prepare supersedes this GET.
    const ticket = item.video ? beginRequest('preview') : null;
    $('empty').hidden = true;
    $('detail').hidden = false;
    $('title').textContent = item.title ?? item.ref.id;
    $('body').textContent = item.text ?? '';
    $('body-state').textContent = (item.bodyState === 'summary' ? '仅摘要，尚未抓取完整正文' : '已有正文') + (item.textTruncated ? ' · 长文已截断，继续精读请使用 detail' : '');
    $('author').textContent = [item.author, item.publishedAt, item.stats ? JSON.stringify(item.stats) : ''].filter(Boolean).join(' · ');
    $('item-meta').textContent = `${item.ref.platform} · ${item.type} · ${state.batch.collectedAt}`;
    const grid = $('images');
    grid.replaceChildren();
    state.images = item.images;
    item.images.forEach((url, i) => { const image = new Image(); image.alt = `图片 ${i + 1}`; image.src = url; image.onerror = () => { if (!ownsView(epoch)) return; image.replaceWith(node('span', `图片 ${i + 1} 未缓存 / 已过期`, 'muted')); }; image.onclick = () => { if (!ownsView(epoch)) return; state.imageIndex = i; $('large-image').src = url; $('lightbox').showModal(); }; grid.append(image); });
    if (item.missingImages)
        grid.append(node('p', `${item.missingImages} 张图片未缓存或已过期；可显式重新抓取，本地浏览不会补抓。`, 'muted'));
    $('comments').replaceChildren();
    const roots = state.batches.filter(b => b.operation === 'comments' && b.platform === item.ref.platform && b.account === state.batch.account);
    for (const batch of roots) {
        const comments = batch.items.filter(c => c.contentRef?.platform === item.ref.platform && c.contentRef?.id === item.ref.id);
        if (!comments.length)
            continue;
        const details = node('details');
        details.append(node('summary', `本地已有评论 ${comments.length} 条 · ${batch.identity}/${batch.account} · 展开零平台请求`));
        for (const c of comments) {
            const row = node('p', `${c.parentId ? '↳ ' : ''}${c.author ?? ''} ${c.text ?? c.title ?? c.ref.id}`);
            row.dataset.parentId = c.parentId ?? '';
            const cImgCount = (c.images?.length ?? 0) + (c.missingImages ?? 0);
            if (cImgCount > 0) {
                for (let ci = 0; ci < cImgCount; ci++) {
                    const btn = node('button', cImgCount > 1 ? `下载评论配图 ${ci + 1}` : '下载评论配图');
                    btn.type = 'button';
                    btn.dataset.commentDownload = c.ref.id;
                    btn.onclick = () => {
                        void startDownload('comment_image', {
                            batchId: batch.id,
                            itemKey: c.key,
                            platform: c.ref.platform,
                            id: c.ref.id,
                            commentId: c.ref.id,
                            ...(cImgCount > 1 ? { imageIndex: ci } : {}),
                        });
                    };
                    row.append(' ', btn);
                }
            }
            details.append(row);
        }
        $('comments').append(details);
    }
    $('comments').append(node('p', '新增评论请显式调用普通 comments；本地展开不会补抓。', 'muted'));
    $('video-area').hidden = !item.video;
    updateDownloadButtons(item);
    list();
    await saveContext(epoch);
    if (!ticket || !ownsRequest(ticket, 'preview')) return;
    try {
        const r = await api('/api/preview?' + query(item.ref));
        if (ownsRequest(ticket, 'preview') && r.preview) showPreview(r.preview, ticket);
    } catch (error) { requestError(ticket, 'preview', error); }
}
function showPreview(p, ticket) {
    if (!ownsRequest(ticket, 'preview')) return;
    state.preview = p; $('prepare').hidden = true;
    $('video-status').textContent = '全片 ' + p.duration.toFixed(2) + ' 秒 · ' + p.frames.length + ' 格 · ' + p.width + '×' + p.height + ' · ' + p.createdAt;
    $('overview').src = '/api/asset?' + query({ ...p.ref, file: p.overview }); $('overview').hidden = false;
    $('player').src = '/api/media?' + query(p.ref); $('player').hidden = false;
    const frames = $('frame-buttons'); frames.replaceChildren();
    p.frames.forEach((f, i) => {
        const button = node('button', (i + 1) + ' · ' + f.seconds.toFixed(2) + 's');
        button.onclick = () => { if (!ownsView(ticket.epoch)) return; $('frame-seconds').value = String(f.seconds); void readFrame(); };
        frames.append(button);
    });
    showCues(p.subtitles?.cues ?? [], p.subtitles?.status === 'available' ? (p.subtitles.automatic === true ? '平台自动字幕' : '已有字幕') : p.subtitles?.error ? '已有字幕未能核验；可按需转写' : '未观察到已有字幕；不会自动转写', ticket.epoch);
    void saveContext(ticket.epoch);
}
function showCues(cues, label, epoch = state.viewEpoch) { if (!ownsView(epoch)) return; const box = $('subtitles'); box.replaceChildren(node('h2', label)); for (const c of cues) {
    const button = node('button', `${c.start.toFixed(2)} – ${c.end.toFixed(2)}  ${c.text}`, 'cue');
    button.onclick = () => { if (!ownsView(epoch)) return; $('player').currentTime = c.start; void saveContext(epoch); };
    box.append(button);
} }
async function readFrame() {
    if (!state.item) return;
    const ticket = beginRequest('frame'), seconds = Number($('frame-seconds').value);
    $('read-frame').disabled = true;
    try {
        const r = await api('/api/frame', { ...ticket.request, seconds });
        if (!ownsRequest(ticket, 'frame')) return;
        releasePrecision();
        precisionURL = URL.createObjectURL(new Blob([Uint8Array.from(atob(r.image), c => c.charCodeAt(0))], { type: 'image/jpeg' }));
        $('precision').src = precisionURL; $('precision').hidden = false;
        $('video-status').textContent = '精读原帧 · 源时间 ' + r.seconds.toFixed(3) + ' 秒';
    } catch (error) { requestError(ticket, 'frame', error); }
    finally { if (ownsRequest(ticket, 'frame')) $('read-frame').disabled = false; }
}
$('prepare').onclick = async () => {
    if (!state.item) return;
    const ticket = beginRequest('preview'); $('prepare').disabled = true;
    $('video-status').textContent = '正在取得轻量预览流并生成覆盖全片的分镜…';
    try {
        const r = await api('/api/prepare', ticket.request);
        if (ownsRequest(ticket, 'preview')) showPreview(r.preview, ticket);
    } catch (error) {
        if (ownsRequest(ticket, 'preview')) { message(error); $('video-status').textContent = '本条预览未完成；其他条目仍可继续。'; }
    } finally { if (ownsRequest(ticket, 'preview')) $('prepare').disabled = false; }
};
$('read-frame').onclick = () => { void readFrame(); };
$('asr').onclick = async () => {
    if (!state.item) return;
    const ticket = beginRequest('asr'); $('asr').disabled = true;
    try {
        const r = await api('/api/asr', { ...ticket.request, enabled: true, language: 'auto' });
        if (ownsRequest(ticket, 'asr')) showCues(r.cues, r.skipped ? '已有字幕优先，无需本地转写' : '本地转写 · ' + r.backend + ' · ' + (r.elapsedMs / 1000).toFixed(1) + '秒', ticket.epoch);
    } catch (error) { requestError(ticket, 'asr', error); }
    finally { if (ownsRequest(ticket, 'asr')) $('asr').disabled = false; }
};
let activeDownloadTaskId = null, downloadPollTimer = null;
function stopDownloadPoll() {
    if (downloadPollTimer) { clearInterval(downloadPollTimer); downloadPollTimer = null; }
}
function updateDownloadButtons(item) {
    const imgCount = (item.images?.length ?? 0) + (item.missingImages ?? 0);
    const isComment = item.type === 'comment';
    const hasVideo = Boolean(item.video);
    const hasSingleImage = !isComment && imgCount === 1;
    const hasMultiImages = !isComment && imgCount > 1;
    const hasCover = hasVideo || imgCount > 0;
    const hasCommentImage = isComment && imgCount > 0;
    $('dl-video').hidden = !hasVideo;
    $('dl-image').hidden = !hasSingleImage;
    $('dl-images').hidden = !hasMultiImages;
    $('dl-cover').hidden = !hasCover;
    $('dl-comment-image').hidden = !hasCommentImage;
    $('download-area').hidden = !(hasVideo || hasSingleImage || hasMultiImages || hasCover || hasCommentImage);
}
async function startDownload(target, overrideReq = null) {
    if (!overrideReq && (!state.item || !state.batch)) return;
    stopDownloadPoll();
    const epoch = state.viewEpoch;
    $('download-area').hidden = false;
    $('dl-status').textContent = '正在提交下载任务…';
    $('dl-path').textContent = '';
    $('dl-cancel').hidden = false;
    $('dl-cancel').disabled = false;
    try {
        const req = overrideReq ? { ...overrideReq, target } : { ...selectedRequest(), target };
        if (!overrideReq && target === 'comment_image' && state.item.type === 'comment') {
            req.commentId = state.item.ref.id;
            const imgCount = (state.item.images?.length ?? 0) + (state.item.missingImages ?? 0);
            if (imgCount > 1 && req.imageIndex === undefined) req.imageIndex = 0;
        }
        const task = await api('/api/download', req);
        if (!ownsView(epoch)) return;
        activeDownloadTaskId = task.taskId;
        $('dl-status').textContent = task.message ?? '下载进行中…';
        downloadPollTimer = setInterval(async () => {
            if (!ownsView(epoch) || !activeDownloadTaskId) { stopDownloadPoll(); return; }
            try {
                const st = await api('/api/download/status?' + query({ taskId: activeDownloadTaskId }));
                if (!ownsView(epoch)) { stopDownloadPoll(); return; }
                $('dl-status').textContent = `${st.stage} · ${st.progress ?? 0}% · ${st.message ?? ''}`;
                if (st.status === 'completed') {
                    stopDownloadPoll();
                    $('dl-cancel').hidden = true;
                    $('dl-path').textContent = '已保存至：' + (st.outputPath ?? '');
                } else if (st.status === 'failed' || st.status === 'cancelled') {
                    stopDownloadPoll();
                    $('dl-cancel').hidden = true;
                    if (st.error?.message) $('dl-path').textContent = st.error.message + (st.error.hint ? '（' + st.error.hint + '）' : '');
                }
            } catch (err) {
                stopDownloadPoll();
                $('dl-cancel').hidden = true;
                message(err);
            }
        }, 400);
    } catch (error) {
        $('dl-cancel').hidden = true;
        if (ownsView(epoch)) message(error);
    }
}
$('dl-video').onclick = () => { void startDownload('video'); };
$('dl-image').onclick = () => { void startDownload('image'); };
$('dl-images').onclick = () => { void startDownload('images'); };
$('dl-cover').onclick = () => { void startDownload('cover'); };
$('dl-comment-image').onclick = () => { void startDownload('comment_image'); };
$('dl-cancel').onclick = async () => {
    if (!activeDownloadTaskId) return;
    $('dl-cancel').disabled = true;
    try { await api('/api/download/cancel', { taskId: activeDownloadTaskId }); } catch (error) { message(error); }
};
let lastContextWrite = 0;
$('player').addEventListener('timeupdate', () => { if (Date.now() - lastContextWrite > 750) {
    lastContextWrite = Date.now();
    void saveContext();
} });
$('player').addEventListener('seeked', () => { void saveContext(); });
$('player').addEventListener('pause', () => { void saveContext(); });
$('filter').onchange = list;
$('batch').onchange = () => showBatch(state.batches.find(b => b.id === $('batch').value));
$('theme').onclick = () => { const dark = document.documentElement.dataset.theme !== 'dark'; document.documentElement.dataset.theme = dark ? 'dark' : 'light'; $('theme').textContent = dark ? '浅色编辑室' : '暗室模式'; };
$('image-close').onclick = () => $('lightbox').close();
for (const [id, delta] of [['image-prev', -1], ['image-next', 1]])
    $(id).onclick = () => { state.imageIndex = (state.imageIndex + delta + state.images.length) % state.images.length; $('large-image').src = state.images[state.imageIndex]; };
let refreshSequence = 0, initialized = false;
async function refresh() {
    const sequence = ++refreshSequence, epoch = state.viewEpoch;
    try {
        const result = await api('/api/batches');
        if (sequence !== refreshSequence) return;
        state.batches = result.batches; state.asr = result.asr;
        const selectBox = $('batch'), old = state.batch?.id, selectedKey = state.item?.key;
        selectBox.replaceChildren();
        for (const b of state.batches) {
            const option = node('option', b.platform + ' · ' + b.operation + ' · ' + b.items.length + ' · ' + b.collectedAt);
            option.value = b.id; selectBox.append(option);
        }
        const retained = state.batches.find(b => b.id === old);
        const retainedItem = retained?.items.find(item => item.key === selectedKey);
        if (retained && (!selectedKey || retainedItem)) {
            // Polling updates backing objects, never the selected view or player.
            state.batch = retained; if (retainedItem) state.item = retainedItem;
            selectBox.value = retained.id; batchMeta(); $('asr').hidden = !state.asr?.configured;
        } else if (state.batches[0]) showBatch(state.batches[0]);
        else if (!initialized || state.batch || state.item) showBatch(null);
        initialized = true;
    } catch (error) { if (sequence === refreshSequence && ownsView(epoch)) message(error); }
}
(async () => {
    if (token) await api('/api/session', {}, { authorization: 'Bearer ' + token });
    await refresh(); setInterval(() => { void refresh(); }, 2000);
})().catch(message);
