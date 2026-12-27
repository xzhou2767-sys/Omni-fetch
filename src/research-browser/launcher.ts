import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { config } from '../core/config.js';
import { Deadline } from '../core/deadline.js';
import { AppError } from '../core/errors.js';

const DAILY_PROFILE_PATTERNS = [
  /[\\/]google[\\/]chrome[\\/]user data(?:[\\/]|$)/i,
  /[\\/]microsoft[\\/]edge[\\/]user data(?:[\\/]|$)/i,
  /[\\/]chromium[\\/]user data(?:[\\/]|$)/i,
  /[\\/]\.config[\\/](?:google-chrome|chromium|microsoft-edge)(?:[\\/]|$)/i,
  /[\\/]application support[\\/](?:google[\\/]chrome|microsoft edge|chromium)(?:[\\/]|$)/i,
];

/** Hard-rejects any path pointing to or inside a daily Chrome/Edge/Chromium User Data directory. */
export function assertNotDailyBrowserProfile(candidatePath: string): string {
  const resolved = path.resolve(candidatePath);
  for (const pattern of DAILY_PROFILE_PATTERNS) {
    if (pattern.test(resolved)) {
      throw new AppError(
        'invalid_argument',
        '严禁使用系统日常 Chrome/Edge User Data 目录作为研究浏览器 Profile',
        { hint: '请使用隔离的 <OMNI_DATA_DIR>/research-chrome/<slot>/ 目录' },
      );
    }
  }
  return resolved;
}

export function resolveResearchProfileDir(
  slot = 'default',
  dataDir = config.dataDir,
  customProfileDir?: string,
): string {
  if (customProfileDir) {
    return assertNotDailyBrowserProfile(customProfileDir);
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(slot)) {
    throw new AppError('invalid_argument', '研究浏览器槽位名称无效');
  }
  return assertNotDailyBrowserProfile(path.join(dataDir, 'research-chrome', slot));
}

export function candidateBrowserExecutables(): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

  if (process.platform === 'win32') {
    return [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/microsoft-edge',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
}

export function findSystemBrowserExecutable(overridePath?: string): string {
  const explicit = overridePath ?? process.env.OMNI_RESEARCH_CHROME_EXECUTABLE;
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new AppError('unsupported', `指定的研究浏览器可执行文件不存在: ${explicit}`);
    }
    return explicit;
  }
  for (const candidate of candidateBrowserExecutables()) {
    if (existsSync(candidate)) return candidate;
  }
  throw new AppError('unsupported', '未找到可用的本机系统 Chrome 或 Edge 可执行文件', {
    hint: '请安装系统 Chrome/Edge，或通过 OMNI_RESEARCH_CHROME_EXECUTABLE 指定路径',
  });
}

async function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForCdpVersion(
  port: number,
  deadline: Deadline,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  while (deadline.remaining() > 0) {
    if (signal?.aborted) {
      throw new AppError('timeout', '研究浏览器启动已取消');
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.any([
          AbortSignal.timeout(Math.min(1500, Math.max(200, deadline.remaining()))),
          ...(signal ? [signal] : []),
        ]),
      });
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
    } catch {
      // retry until deadline
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new AppError('timeout', `研究浏览器 CDP 端口 127.0.0.1:${port} 启动超时`);
}

export interface LaunchResearchBrowserOptions {
  slot?: string;
  dataDir?: string;
  profileDir?: string;
  executablePath?: string;
  attachPort?: number;
  port?: number;
  headless?: boolean;
  proxyServer?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ResearchBrowserHandle {
  port: number;
  profileDir: string;
  ownedProcess: boolean;
  versionInfo: Record<string, unknown>;
  close(): Promise<void>;
}

export async function launchResearchBrowser(
  options: LaunchResearchBrowserOptions = {},
): Promise<ResearchBrowserHandle> {
  const deadline = new Deadline(options.timeoutMs ?? 20_000);
  const profileDir = resolveResearchProfileDir(
    options.slot ?? 'default',
    options.dataDir ?? config.dataDir,
    options.profileDir,
  );

  if (options.attachPort !== undefined) {
    if (!Number.isInteger(options.attachPort) || options.attachPort <= 0 || options.attachPort > 65535) {
      throw new AppError('invalid_argument', 'attachPort 必须是 1-65535 的合法端口');
    }
    const versionInfo = await waitForCdpVersion(options.attachPort, deadline, options.signal);
    return {
      port: options.attachPort,
      profileDir,
      ownedProcess: false,
      versionInfo,
      async close() {
        // Attached browser is externally owned; never terminate host process.
      },
    };
  }

  const executable = findSystemBrowserExecutable(options.executablePath);
  await mkdir(profileDir, { recursive: true });
  const port = options.port ?? (await getFreeLoopbackPort());
  const proxy =
    options.proxyServer ??
    (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || undefined);

  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-features=Translate',
    ...(options.headless === false ? [] : ['--headless=new']),
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    'about:blank',
  ];

  const child: ChildProcess = spawn(executable, args, {
    stdio: 'ignore',
    windowsHide: options.headless !== false,
  });

  let exited = false;
  let exitError: string | undefined;
  child.once('exit', (code, sig) => {
    exited = true;
    exitError = `code=${code ?? 'null'} signal=${sig ?? 'null'}`;
  });
  child.once('error', (err) => {
    exited = true;
    exitError = err.message;
  });

  const killChild = async () => {
    if (exited || child.exitCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      if (exited || child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  try {
    const versionInfo = await Promise.race([
      waitForCdpVersion(port, deadline, options.signal),
      new Promise<never>((_, reject) => {
        const check = setInterval(() => {
          if (exited) {
            clearInterval(check);
            reject(new AppError('network_error', `研究浏览器启动失败 (${exitError ?? 'exited'})`));
          }
        }, 50);
        check.unref();
      }),
    ]);

    let closed = false;
    return {
      port,
      profileDir,
      ownedProcess: true,
      versionInfo,
      async close() {
        if (closed) return;
        closed = true;
        await killChild();
      },
    };
  } catch (err) {
    await killChild();
    throw err;
  }
}
