import type { Route } from "playwright";

/** One request may leave the page. Responses/scroll timing are not the budget boundary. */
export function createPopularGate(pageNumber: number) {
  const observation = { allowedRequests: 0, blockedRequests: 0, blockedPages: [] as number[], domOrderMatched: false };
  const route = async (requestRoute: Route): Promise<void> => {
    const url = new URL(requestRoute.request().url());
    if (url.hostname !== "api.bilibili.com" || url.pathname !== "/x/web-interface/popular") {
      await requestRoute.continue();
      return;
    }
    const pn = Number(url.searchParams.get("pn"));
    if (url.searchParams.get("pn") !== String(pageNumber) || url.searchParams.get("ps") !== "20" || observation.allowedRequests >= 1) {
      observation.blockedRequests++;
      if (Number.isSafeInteger(pn)) observation.blockedPages.push(pn);
      await requestRoute.abort("blockedbyclient");
      return;
    }
    observation.allowedRequests++;
    await requestRoute.continue();
  };
  return { route, observation };
}
