import { authFetch } from "./http.js";

const kPath = "/api/telegram/groups/discovery-import";
const kProblemFields = ["type", "title", "status", "detail", "code", "fix", "retry", "sideEffects"];

const parseResponse = async (res, fallbackError) => {
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error(fallbackError), { status: res.status, problem: { title: fallbackError, status: res.status, detail: text.slice(0, 300) } });
  }
  if (res.ok && data?.ok !== false) return data;
  const problem = { status: res.status };
  for (const field of kProblemFields) if (data?.[field] !== undefined) problem[field] = data[field];
  if (!problem.title) problem.title = data?.message || data?.error || fallbackError;
  throw Object.assign(new Error(problem.title), { status: res.status, code: problem.code, problem });
};

export const telegramDiscoveryImportUrl = ({ accountId = "default", grantId = "", chatId = "", q = "", page = 0, pageSize = 0, topicsPage = 0, topicsPageSize = null } = {}) => {
  const params = new URLSearchParams();
  const account = String(accountId || "").trim();
  if (account && account !== "default") params.set("accountId", account);
  if (grantId) params.set("grantId", String(grantId));
  if (chatId) params.set("chatId", String(chatId));
  if (q) params.set("q", String(q));
  if (page) params.set("page", String(page));
  if (pageSize) params.set("pageSize", String(pageSize));
  if (topicsPage) params.set("topicsPage", String(topicsPage));
  if (topicsPageSize !== null && topicsPageSize !== undefined) params.set("topicsPageSize", String(topicsPageSize));
  const query = params.toString();
  return kPath + (query ? "?" + query : "");
};

export async function fetchTelegramDiscoveryImport(options = {}) {
  const res = await authFetch(telegramDiscoveryImportUrl(options));
  return parseResponse(res, "Could not load the imported names");
}

export async function importTelegramDiscoverySnapshot({ accountId = "default", snapshot } = {}) {
  const res = await authFetch(telegramDiscoveryImportUrl({ accountId }), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ snapshot }),
  });
  return parseResponse(res, "Could not import the directory file");
}

export async function clearTelegramDiscoveryImport({ accountId = "default", grantId = "" } = {}) {
  const res = await authFetch(telegramDiscoveryImportUrl({ accountId, grantId }), { method: "DELETE" });
  return parseResponse(res, "Could not clear the imported names");
}
