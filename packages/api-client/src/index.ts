import { pullSchema, eventSchema, type Mutation } from "@veylo/shared";
export class ApiError extends Error {
  constructor(
    public status: number,
    public data: unknown,
  ) {
    super(`API: ${status}`);
  }
}
export async function request<T = unknown>(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers:
      body === undefined ? {} : { "Content-Type": "application/json", "X-Veylo-Request": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw new ApiError(response.status, data);
  return data as T;
}
export const api = {
  pull: async (cursor: number) => pullSchema.parse(await request(`/sync?cursor=${cursor}`)),
  push: async (mutation: Mutation) => eventSchema.parse(await request("/sync", mutation)),
};
