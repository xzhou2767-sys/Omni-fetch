export const BILI = {
  origin: "https://www.bilibili.com",
  // 视频分类页才走 search/type（综合页走 search/all/v2 的分组结构）。
  searchUrl: (keyword: string, page = 1) =>
    `https://search.bilibili.com/video?keyword=${encodeURIComponent(keyword)}&page=${page}`,
  videoUrl: (bvid: string) => `${BILI.origin}/video/${encodeURIComponent(bvid)}/`,
  navApi: "https://api.bilibili.com/x/web-interface/nav",
  loginPage: "https://passport.bilibili.com/login",
} as const;

/**
 * 拦截点：页面首屏必然触发的接口。
 * 平台改版时优先改这里，再改 parse.ts 的字段映射。
 */
export const API_PATHS = {
  search: /^\/x\/web-interface\/(wbi\/)?search\/(type|all\/v2)$/,
  view: /^\/x\/web-interface\/view$/,
  playurl: /^\/x\/player\/(wbi\/)?playurl$/,
} as const;
