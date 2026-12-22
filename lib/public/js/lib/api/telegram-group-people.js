import { authFetch } from "./http.js";

// The people a Telegram group offers for "Trusted people" (TG-28393 v3).
// Read-only. A failure is thrown with the problem body's own fields, so the
// picker shows what the server said instead of an empty list.
const kProblemFields = ["type", "title", "status", "detail", "code", "fix", "retry", "sideEffects"];

export const telegramGroupPeopleUrl = (groupId, { accountId = "default" } = {}) => {
  const normalized = String(accountId || "").trim();
  return (
    "/api/telegram/groups/" +
    encodeURIComponent(String(groupId)) +
    "/people" +
    (normalized && normalized !== "default" ? "?accountId=" + encodeURIComponent(normalized) : "")
  );
};

export async function fetchTelegramGroupPeople(groupId, { accountId = "default" } = {}) {
  const fallbackError = "Could not load the people in this group";
  const res = await authFetch(telegramGroupPeopleUrl(groupId, { accountId }));
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error(fallbackError), { status: res.status, problem: { title: fallbackError, status: res.status } });
  }
  if (res.ok && data?.ok !== false) return data;
  const problem = { status: res.status };
  for (const field of kProblemFields) if (data?.[field] !== undefined) problem[field] = data[field];
  if (!problem.title) problem.title = data?.message || data?.error || fallbackError;
  throw Object.assign(new Error(problem.title), { status: res.status, code: problem.code, problem });
}
