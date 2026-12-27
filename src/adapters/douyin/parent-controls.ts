/** Private DOM boundaries measured in R5. Own React reflection may execute Proxy traps; no claim of zero app side effects. No requests, handler calls or synthetic clicks. */
export function inspectDouyinParentUi(){
 const nodes=Array.from(document.querySelectorAll<HTMLElement>('[data-e2e="login-modal"],[data-e2e="login-dialog"]'));
 const visible=(el:HTMLElement)=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&r.bottom>0&&r.right>0&&r.top<innerHeight&&r.left<innerWidth&&s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity||1)>0;};
 return {challenge:document.title.trim()==='验证码中间页',login:nodes.length<=16&&nodes.some(visible),limited:nodes.length>16};
}
/** Bounded parent target. Optional single bound-row view; caller owns SDK actionability/input. */
/** Research-only current-row binding and read-only-control inspection. The
 * measured primary record is nearest forward_ref.memoizedProps.commentInfo.
 * No whole React graph traversal or app function invocation. Explicit allowScroll
 * permits one scrollIntoView on the uniquely bound primary row. Explicit click
 * mode rebinds everything and clicks only the unique observed read-only control.
 */
export function bindDouyinParentControl(input: any) {
    const out: any = { method: 'nearest-row-commentInfo', diagnosticOnly: true, bound: false, rowMatches: 0, controls: [], candidates: 0, scrolled: false, clicked: false, reason: null };
    const own = (o: any, k: any) => { const d = Object.getOwnPropertyDescriptor(o, k); if (d && !Object.hasOwn(d, 'value'))
        throw 'accessor-unknown'; return d?.value; };
    const object = (o: any) => o !== null && typeof o === 'object';
    const fail = (reason: any) => { out.reason = reason; return input?.diagnosticOnly === true ? out : null; };
    try {
        const root = input?.root;
        if (typeof root?.cid !== 'string' || !/^[0-9]{1,32}$/.test(root.cid) || typeof root.aweme_id !== 'string' || !/^[0-9]{1,32}$/.test(root.aweme_id) || root.reply_id !== '0' || !Number.isSafeInteger(root.reply_comment_total) || root.reply_comment_total < 2)
            return fail('eligible-native-root-missing');
        const u = new URL(location.href);
        const researchProducer = input?.researchNaturalJingxuan === true && u.origin === 'https://www.douyin.com' && u.pathname === '/jingxuan' && !u.hash && location.href === input.approvedProducerHref;
        if ((input?.researchNaturalJingxuan === true && location.href !== input.approvedProducerHref) || (!researchProducer && (u.origin !== 'https://www.douyin.com' || !['/video/' + root.aweme_id, '/video/' + root.aweme_id + '/'].includes(u.pathname) || u.search || u.hash)))
            return fail('document-not-target');
        const visible = (el: any) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0; };
        if (String((document as any).title ?? '').trim() === '验证码中间页')
            return fail('observed-challenge');
        if ([...(document as any).querySelectorAll('[data-e2e="login-modal"],[data-e2e="login-dialog"]')].some(visible))
            return fail('observed-login');
        const rows = [...(document as any).querySelectorAll('[data-e2e="comment-item"]')];
        if (rows.length > 120)
            return fail('row-budget');
        const matches: any = [];
        for (const row of rows) {
            const keys = Object.getOwnPropertyNames(row);
            if (keys.length > 256)
                return fail('element-key-budget');
            const fibers = keys.filter((k: any) => k.startsWith('__reactFiber$')).map((k: any) => own(row, k));
            if (fibers.length !== 1 || !object(fibers[0]) || own(fibers[0], 'stateNode') !== row)
                return fail('row-host-unproven');
            const owner = own(fibers[0], 'return');
            if (!object(owner) || own(owner, 'stateNode') !== null)
                continue;
            const type = own(owner, 'type');
            if (!object(type) || typeof own(type, '$$typeof') !== 'symbol' || Symbol.keyFor(own(type, '$$typeof')) !== 'react.forward_ref' || typeof own(type, 'render') !== 'function')
                continue;
            const props = own(owner, 'memoizedProps');
            if (!object(props))
                continue;
            const info = own(props, 'commentInfo');
            if (!object(info))
                continue;
            const cid = own(info, 'cid');
            if (cid !== root.cid)
                continue;
            for (const key of ['aweme_id', 'awemeId']) {
                const d = Object.getOwnPropertyDescriptor(info, key);
                if (d && (!Object.hasOwn(d, 'value') || d.value !== root.aweme_id))
                    return fail('video-conflict');
            }
            const reply = own(info, 'reply_id');
            if (reply !== undefined && reply !== '0')
                return fail('root-conflict');
            matches.push(row);
        }
        out.rowMatches = matches.length;
        if (matches.length !== 1)
            return fail(matches.length ? 'row-ambiguous' : 'row-not-found');
        const row = matches[0];
        out.bound = true;
        out.association = { cid: root.cid, aweme_id: root.aweme_id, reply_id: '0', videoSource: 'fresh-native-root', uiPrimaryPath: 'nearest.forward_ref.memoizedProps.commentInfo.cid' };
        if (input?.allowScroll === true && !visible(row)) {
            if (!row.isConnected)
                return null;
            row.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
        const box = row.getBoundingClientRect(), style = getComputedStyle(row);
        out.rowVisible = visible(row);
        out.rowGeometry = { top: box.top, left: box.left, right: box.right, bottom: box.bottom, width: box.width, height: box.height, viewportHeight: innerHeight, viewportWidth: innerWidth, displayNone: style.display === 'none', visibilityHidden: style.visibility === 'hidden', opacityZero: Number(style.opacity || 1) === 0 };
        const nodes = [...row.querySelectorAll('button,a,[role="button"],[tabindex],span,div')];
        if (nodes.length > 180)
            return fail('control-budget');
        const qualified: any = [];
        for (const el of nodes) {
            if (el.closest('[data-e2e="comment-item"]') !== row)
                continue;
            const text = String(el.innerText ?? el.textContent ?? '').replace(/\s+/g, '');
            const kind = !text ? 'empty' : /^(?:展开|查看|更多)(?:\d+)?(?:条)?回复$|^展开更多回复$|^更多回复$/.test(text) ? 'expand-replies' : text.length <= 40 && /^展开/.test(text) && /回复/.test(text) ? 'expand-prefix-other' : 'other';
            let onClick = false;
            const keys = Object.getOwnPropertyNames(el);
            if (keys.length > 256)
                return fail('element-key-budget');
            for (const key of keys)
                if (key.startsWith('__reactProps$')) {
                    const props = own(el, key);
                    if (object(props) && typeof own(props, 'onClick') === 'function')
                        onClick = true;
                }
            const safe = !el.closest('form,a[href]') && el.getAttribute('href') === null && !el.isContentEditable && el.disabled !== true && el.getAttribute('aria-disabled') !== 'true';
            const shown = visible(el);
            const e2e = el.getAttribute('data-e2e');
            if ((kind !== 'other' || e2e === 'video-comment-more') && out.controls.length < 24)
                out.controls.push({ kind, textLength: text.length, onClick, safe, visible: shown, tag: String(el.tagName ?? '').toLowerCase(), e2e: typeof e2e === 'string' && /^[A-Za-z][\w-]{0,63}$/.test(e2e) ? e2e : null });
            if (kind === 'expand-replies' && onClick && safe && shown)
                qualified.push(el);
        }
        const outer = qualified.filter((el: any) => !qualified.some((other: any) => other !== el && other.contains(el)));
        out.candidates = outer.length;
        if (out.rowVisible && outer.length === 1 && row.isConnected === true && outer[0].isConnected === true)
            return input?.diagnosticOnly === true ? out : outer[0];
        return fail(!out.rowVisible ? 'row-not-visible' : outer.length === 1 ? 'unique-readonly-control-observed' : outer.length ? 'readonly-control-ambiguous' : 'readonly-control-not-found');
    }
    catch (error) {
        return fail(typeof error === 'string' && error === 'accessor-unknown' ? error : 'inspection-failed');
    }
}

/** A single normal view gesture on the last root from the CURRENT native proof
 * batch. It does not search the page by text or call request/signature functions.
 * The caller must gate the resulting native request to the exact issued cursor.
 */
export function viewDouyinRootTail(input: any) {
    const out: any = { method: 'current-root-commentInfo-tail-view', rowMatches: 0, scrolled: false, reason: null };
    const own = (o: any, k: any) => { const d = Object.getOwnPropertyDescriptor(o, k); if (d && !Object.hasOwn(d, 'value'))
        throw 'accessor-unknown'; return d?.value; };
    const object = (v: any) => v !== null && typeof v === 'object';
    try {
        const root = input?.root;
        if (typeof root?.cid !== 'string' || !/^[0-9]{1,32}$/.test(root.cid) || typeof root.aweme_id !== 'string' || !/^[0-9]{1,32}$/.test(root.aweme_id) || root.reply_id !== '0')
            return { ...out, reason: 'native-root-proof-invalid' };
        const u = new URL(location.href);
        const researchProducer = input?.researchNaturalJingxuan === true && u.origin === 'https://www.douyin.com' && u.pathname === '/jingxuan' && !u.hash && location.href === input.approvedProducerHref;
        if ((input?.researchNaturalJingxuan === true && location.href !== input.approvedProducerHref) || (!researchProducer && (u.origin !== 'https://www.douyin.com' || !['/video/' + root.aweme_id, '/video/' + root.aweme_id + '/'].includes(u.pathname) || u.search || u.hash)))
            return { ...out, reason: 'document-not-target' };
        const shown = (el: any) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0; };
        if (String((document as any).title ?? '').trim() === '验证码中间页')
            return { ...out, reason: 'observed-challenge' };
        if ([...(document as any).querySelectorAll('[data-e2e="login-modal"],[data-e2e="login-dialog"]')].some(shown))
            return { ...out, reason: 'observed-login' };
        const rows = [...(document as any).querySelectorAll('[data-e2e="comment-item"]')];
        if (rows.length > 120)
            return { ...out, reason: 'row-budget' };
        const matches: any = [];
        for (const row of rows) {
            const keys = Object.getOwnPropertyNames(row);
            if (keys.length > 256)
                return { ...out, reason: 'element-key-budget' };
            const fibers = keys.filter((k: any) => k.startsWith('__reactFiber$')).map((k: any) => own(row, k));
            if (fibers.length !== 1 || !object(fibers[0]) || own(fibers[0], 'stateNode') !== row)
                return { ...out, reason: 'row-host-unproven' };
            const owner = own(fibers[0], 'return');
            if (!object(owner) || own(owner, 'stateNode') !== null)
                continue;
            const type = own(owner, 'type');
            if (!object(type) || typeof own(type, '$$typeof') !== 'symbol' || Symbol.keyFor(own(type, '$$typeof')) !== 'react.forward_ref' || typeof own(type, 'render') !== 'function')
                continue;
            const props = own(owner, 'memoizedProps'), info = object(props) ? own(props, 'commentInfo') : undefined;
            if (!object(info) || own(info, 'cid') !== root.cid)
                continue;
            for (const key of ['aweme_id', 'awemeId']) {
                const d = Object.getOwnPropertyDescriptor(info, key);
                if (d && (!Object.hasOwn(d, 'value') || d.value !== root.aweme_id))
                    return { ...out, reason: 'video-conflict' };
            }
            matches.push(row);
        }
        out.rowMatches = matches.length;
        if (matches.length !== 1)
            return { ...out, reason: matches.length ? 'row-ambiguous' : 'root-tail-not-found' };
        const row = matches[0];
        if (row.isConnected !== true || !shown(row) || typeof row.scrollIntoView !== 'function')
            return { ...out, reason: 'root-tail-not-rendered' };
        row.scrollIntoView({ block: 'end', inline: 'nearest' });
        out.scrolled = true;
        const r = row.getBoundingClientRect();
        out.geometry = { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
        return out;
    }
    catch (error) {
        return { ...out, reason: error === 'accessor-unknown' ? error : 'tail-inspection-failed' };
    }
}

/** Bind a precise normal close/cancel button. Returns metadata or a DOM bundle; never acts. */
export function bindDouyinParentClose(target: any, input: any) {
    const out: any = { source: 'same-root-local-login-prompt-close', bound: false, candidates: 0, closeKind: null, reason: null };
    const fail = (reason: any) => input?.mode === 'bundle' ? null : { ...out, reason };
    const own = (o: any, k: any) => { const d = Object.getOwnPropertyDescriptor(o, k); if (d && !Object.hasOwn(d, 'value'))
        throw 'accessor'; return d?.value; };
    const closeKind = (s: any) => ['取消', '关闭', 'close'].includes(s) ? s : null;
    try {
        const root = input?.root;
        if (typeof root?.cid !== 'string' || !/^[0-9]{1,32}$/.test(root.cid) || typeof root.aweme_id !== 'string' || !/^[0-9]{1,32}$/.test(root.aweme_id) || root.reply_id !== '0')
            return fail('fresh-root-missing');
        const producer = new URL(location.href);
        const researchProducer = input?.researchNaturalJingxuan === true && producer.origin === 'https://www.douyin.com' && producer.pathname === '/jingxuan' && !producer.hash && location.href === input.approvedProducerHref;
        if ((input?.researchNaturalJingxuan === true && location.href !== input.approvedProducerHref) || (!researchProducer && location.href !== 'https://www.douyin.com/video/' + root.aweme_id))
            return fail('document-not-target');
        if (String((document as any).title ?? '').trim() === '验证码中间页')
            return fail('observed-challenge');
        if (target?.isConnected !== true)
            return fail('target-detached');
        const row = target.closest('[data-e2e="comment-item"]');
        if (!row)
            return fail('row-missing');
        const keys = Object.getOwnPropertyNames(row);
        if (keys.length > 256)
            return fail('row-key-budget');
        const fibers = keys.filter((k: any) => k.startsWith('__reactFiber$'));
        if (fibers.length !== 1)
            return fail('row-host-unproven');
        const fiber = own(row, fibers[0]);
        if (!fiber || own(fiber, 'stateNode') !== row)
            return fail('row-host-unproven');
        const owner = own(fiber, 'return');
        if (!owner || own(owner, 'stateNode') !== null)
            return fail('nearest-owner-missing');
        const type = own(owner, 'type');
        if (!type || typeof own(type, '$$typeof') !== 'symbol' || Symbol.keyFor(own(type, '$$typeof')) !== 'react.forward_ref' || typeof own(type, 'render') !== 'function')
            return fail('nearest-owner-unproven');
        const props = own(owner, 'memoizedProps'), info = props && own(props, 'commentInfo');
        if (!info || own(info, 'cid') !== root.cid)
            return fail('root-cid-mismatch');
        for (const key of ['aweme_id', 'awemeId']) {
            const value = own(info, key);
            if (value !== undefined && value !== root.aweme_id)
                return fail('video-conflict');
        }
        const visible = (e: any) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return [r.left, r.top, r.right, r.bottom, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0; };
        if (!visible(target))
            return fail('target-not-visible');
        const r = target.getBoundingClientRect(), hits = (document as any).elementsFromPoint((Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2, (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2);
        if (hits.length > 256)
            return fail('hit-budget');
        const mask = hits[0];
        if (!mask || mask === target || mask.contains(target) || target.contains(mask))
            return fail('independent-mask-missing');
        const portal = mask.parentElement;
        if (!portal || ['BODY', 'HTML'].includes(portal.tagName))
            return fail('portal-missing');
        const children = [...portal.children];
        if (children.length > 12)
            return fail('portal-child-budget');
        const queue = children.map((node: any) => ({ node, depth: 0 })), seen = new Set(), candidates: any = [];
        let count = 0, login = false;
        while (queue.length) {
            if (++count > 80)
                return fail('portal-node-budget');
            const { node, depth } = queue.shift()!;
            if (seen.has(node))
                return fail('portal-cycle');
            seen.add(node);
            const text = String(node.innerText ?? node.textContent ?? '').trim(), label = String(node.getAttribute('aria-label') ?? '').trim(), title = String(node.getAttribute('title') ?? '');
            if (text.length > 512 || label.length > 512 || title.length > 512)
                return fail('portal-text-budget');
            const clue = text + label + title;
            if (visible(node) && ['请完成下方验证', '请完成验证', '请进行安全验证', '拖动滑块完成拼图', '请通过验证'].some((v: any) => clue.includes(v)))
                return fail('observed-challenge');
            if (/验证|验证码|安全验证|隐私|协议|权限|年龄/.test(clue))
                return fail('prompt-role-not-dismissible');
            if (/登录/.test(clue))
                login = true;
            if (String(node.tagName).toUpperCase() === 'IFRAME')
                return fail('prompt-frame-unknown');
            if (text && !closeKind(text) && closeKind(label))
                return fail('close-label-conflict');
            const kind = closeKind(text) ?? closeKind(label);
            if (kind && String(node.tagName).toUpperCase() === 'BUTTON' && visible(node) && node.disabled !== true && node.inert !== true && node.getAttribute('aria-disabled') !== 'true' && node.type !== 'submit' && !node.closest('form,a[href],[contenteditable]') && !node.isContentEditable) {
                if (closeKind(text) && closeKind(label) && closeKind(text) !== closeKind(label))
                    return fail('close-label-conflict');
                candidates.push({ element: node, kind });
            }
            const next = [...node.children];
            if (depth >= 5 && next.length)
                return fail('portal-depth-budget');
            if (count + queue.length + next.length > 80)
                return fail('portal-node-budget');
            queue.push(...next.map((child: any) => ({ node: child, depth: depth + 1 })));
        }
        out.bound = true;
        out.candidates = candidates.length;
        if (!login)
            return fail('login-prompt-unproven');
        if (candidates.length !== 1)
            return fail(candidates.length ? 'close-control-ambiguous' : 'close-control-missing');
        out.closeKind = candidates[0].kind;
        if (input?.mode === 'bundle')
            return { control: candidates[0].element, portal, mask, closeKind: out.closeKind, rootCid: root.cid };
        return fail('unique-normal-close-control');
    }
    catch (e) {
        return fail(e === 'accessor' ? 'accessor-unknown' : 'inspection-failed');
    }
}
