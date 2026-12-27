import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** 仓库根目录：src/core → ../..，dist/core → ../..，两者一致。 */
export const repoRoot = path.resolve(here, "../..");

// Playwright 默认把浏览器装到用户目录；沙箱只允许写工作区，因此固定到仓库内。
process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(repoRoot, ".playwright-browsers");
