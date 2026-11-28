"use client";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const res = await fetch(`/api/${path}`, {
    method: init.method ?? (init.body !== undefined || init.form ? "POST" : "GET"),
    headers: init.form ? undefined : init.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    credentials: "same-origin",
  });
  if (res.status === 401 && !path.startsWith("auth/")) {
    window.location.href = "/login";
    throw new ApiError(401, "unauthenticated", "Please sign in");
  }
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  // Security policy requires account steps first; the Mail page shows them.
  if (res.status === 403 && data?.error?.code === "action_required" && window.location.pathname !== "/mail") window.location.href = "/mail";
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? "error", data?.error?.message ?? `Request failed (${res.status})`, data?.error?.details);
  return data as T;
}
