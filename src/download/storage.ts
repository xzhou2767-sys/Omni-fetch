import { createHash, randomUUID } from 'node:crypto';
import { lstat, link, mkdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../core/errors.js';
import { opsLock } from '../core/ops-storage.js';

const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;

export function sanitizeSegment(raw: string, fallback: string, maxLen = 80): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, '-')
    .replace(/\.+$/g, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  if (!cleaned || cleaned === '.' || cleaned === '..' || RESERVED_WINDOWS_NAME.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

export function assertSafeSegmentInput(raw: string, fieldName: string): void {
  if (/^(?:\\\\|\/\/)/.test(raw)) {
    throw new AppError('invalid_argument', `${fieldName} 不接受 UNC 或设备路径`);
  }
  if (raw.includes('..') || /[\\/]/.test(raw)) {
    throw new AppError('invalid_argument', `${fieldName} 包含非法路径分隔或穿越字符`);
  }
  const base = raw.split('.')[0] ?? raw;
  if (RESERVED_WINDOWS_NAME.test(raw) || RESERVED_WINDOWS_NAME.test(base)) {
    throw new AppError('invalid_argument', `${fieldName} 包含 Windows 保留设备名`);
  }
}

export async function assertSafeDownloadPath(downloadsRoot: string, relativePath: string): Promise<string> {
  if (/^(?:\\\\|\/\/)/.test(relativePath) || path.isAbsolute(relativePath)) {
    throw new AppError('invalid_argument', '下载目标路径不允许绝对路径或 UNC 路径');
  }
  const resolvedRoot = path.resolve(downloadsRoot);
  const target = path.resolve(resolvedRoot, relativePath);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new AppError('invalid_argument', '下载目标路径发生目录穿越越界');
  }

  // Check each segment inside downloadsRoot for symlinks / directory junctions and Windows reserved names
  const relParts = target.slice(resolvedRoot.length).split(path.sep).filter(Boolean);
  for (const part of relParts) {
    if (RESERVED_WINDOWS_NAME.test(part)) {
      throw new AppError('invalid_argument', `下载路径包含 Windows 保留名：${part}`);
    }
  }

  let rootReal: string | undefined;
  try {
    const rootStat = await lstat(resolvedRoot);
    if (rootStat.isSymbolicLink()) {
      throw new AppError('invalid_argument', '下载根目录不能是符号链接或目录联接');
    }
    rootReal = await realpath(resolvedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  let current = resolvedRoot;
  let currentReal = rootReal ?? resolvedRoot;
  for (const part of relParts) {
    current = path.join(current, part);
    currentReal = path.join(currentReal, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        throw new AppError('invalid_argument', `下载路径存在符号链接或目录联接：${part}`);
      }
      const actualReal = await realpath(current);
      if (actualReal.toLowerCase() !== currentReal.toLowerCase()) {
        throw new AppError('invalid_argument', `下载路径实际解析越界：${part}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  return target;
}

export function buildDownloadRelativeTarget(params: {
  platform: string;
  id: string;
  slug?: string;
  target: 'video' | 'image' | 'images' | 'live_photo' | 'cover' | 'comment_image';
  ext?: string;
  imageIndex?: number;
  commentId?: string;
}): string {
  assertSafeSegmentInput(params.platform, 'platform');
  if (params.slug) {
    if (/^(?:\\\\|\/\/)/.test(params.slug) || params.slug.includes('..')) {
      throw new AppError('invalid_argument', 'slug 包含非法路径字符');
    }
  }
  const safePlatform = sanitizeSegment(params.platform, 'unknown', 40);
  const safeId = sanitizeSegment(params.id, 'item', 80);
  const safeSlug = sanitizeSegment(params.slug ?? 'media', 'media', 60);
  const base = `${safeId}-${safeSlug}`;

  if (params.target === 'images' || params.target === 'live_photo') {
    const suffix = params.target === 'live_photo' ? '-live' : '';
    return path.join(safePlatform, `${base}${suffix}`);
  }

  const cleanExt = (params.ext ?? 'bin').replace(/^\./, '').toLowerCase();
  if (params.target === 'cover') {
    return path.join(safePlatform, `${base}-cover.${cleanExt}`);
  }
  if (params.target === 'comment_image') {
    const safeCid = sanitizeSegment(params.commentId ?? 'comment', 'comment', 40);
    const idxPart = params.imageIndex !== undefined ? `-${params.imageIndex + 1}` : '';
    return path.join(safePlatform, `${base}-comment-${safeCid}${idxPart}.${cleanExt}`);
  }
  if (params.target === 'image' && params.imageIndex !== undefined) {
    return path.join(safePlatform, `${base}-img-${params.imageIndex + 1}.${cleanExt}`);
  }
  return path.join(safePlatform, `${base}.${cleanExt}`);
}

export function targetLockKey(targetPath: string): string {
  const normalized = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  return 'dl-' + createHash('sha256').update(normalized).digest('hex').slice(0, 32);
}

export async function createStagingDir(dataDir: string, taskId: string): Promise<string> {
  const downloadsRoot = path.join(path.resolve(dataDir), 'downloads');
  const stagingRel = path.join('.staging', sanitizeSegment(taskId, randomUUID(), 64));
  const stagingAbs = await assertSafeDownloadPath(downloadsRoot, stagingRel);
  await mkdir(stagingAbs, { recursive: true });
  return stagingAbs;
}

export async function cleanupStagingDir(stagingDir: string): Promise<void> {
  await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
}

export async function publishSingleFileAtomically(params: {
  dataDir: string;
  stagingFile: string;
  relativeTarget: string;
  budgetMs: number;
  signal?: AbortSignal;
}): Promise<{ finalPath: string; committed: boolean }> {
  const downloadsRoot = path.join(path.resolve(params.dataDir), 'downloads');
  const finalPath = await assertSafeDownloadPath(downloadsRoot, params.relativeTarget);
  const lockKey = targetLockKey(finalPath);
  let committed = false;

  await opsLock(
    params.dataDir,
    lockKey,
    async () => {
      if (params.signal?.aborted) {
        throw new AppError('timeout', '下载在发布提交前已取消');
      }
      await mkdir(path.dirname(finalPath), { recursive: true });
      await assertSafeDownloadPath(downloadsRoot, params.relativeTarget);

      let exists = false;
      try {
        await lstat(finalPath);
        exists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (exists) {
        throw new AppError('invalid_argument', `目标文件已存在，拒绝覆盖：${finalPath}`, {
          hint: '请更换 slug 或先手动处理既有文件',
        });
      }

      try {
        await link(params.stagingFile, finalPath);
        await unlink(params.stagingFile).catch(() => {});
        committed = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new AppError('invalid_argument', `目标文件已存在，拒绝覆盖：${finalPath}`, {
            hint: '请更换 slug 或先手动处理既有文件',
          });
        }
        throw err;
      }
    },
    Math.min(10_000, Math.max(500, params.budgetMs)),
    params.signal,
  );

  return { finalPath, committed };
}

export async function publishBundleDirAtomically(params: {
  dataDir: string;
  stagingBundleDir: string;
  relativeTargetDir: string;
  manifest: unknown;
  budgetMs: number;
  signal?: AbortSignal;
}): Promise<{ finalDir: string; manifestPath: string; committed: boolean }> {
  const downloadsRoot = path.join(path.resolve(params.dataDir), 'downloads');
  const finalDir = await assertSafeDownloadPath(downloadsRoot, params.relativeTargetDir);
  const lockKey = targetLockKey(finalDir);
  let committed = false;

  await opsLock(
    params.dataDir,
    lockKey,
    async () => {
      if (params.signal?.aborted) {
        throw new AppError('timeout', '下载在发布提交前已取消');
      }
      await mkdir(path.dirname(finalDir), { recursive: true });
      await assertSafeDownloadPath(downloadsRoot, params.relativeTargetDir);

      let exists = false;
      try {
        await lstat(finalDir);
        exists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (exists) {
        throw new AppError('invalid_argument', `目标目录已存在，拒绝覆盖：${finalDir}`, {
          hint: '请更换 slug 或先手动处理既有目录',
        });
      }

      const manifestStage = path.join(params.stagingBundleDir, 'manifest.json');
      await writeFile(manifestStage, JSON.stringify(params.manifest, null, 2), { flag: 'w', mode: 0o600 });
      await rename(params.stagingBundleDir, finalDir);
      committed = true;
    },
    Math.min(10_000, Math.max(500, params.budgetMs)),
    params.signal,
  );

  return { finalDir, manifestPath: path.join(finalDir, 'manifest.json'), committed };
}
