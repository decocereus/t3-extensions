export async function call<T>(url: string, route: string, data?: unknown): Promise<T> {
  const response = await fetch(
    url + route,
    data === undefined
      ? { cache: "no-store" }
      : { method: "POST", body: data instanceof File ? data : JSON.stringify(data) },
  );
  if (!response.ok) throw Error((await response.json()).error || "Studio request failed.");
  return response.json();
}
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
