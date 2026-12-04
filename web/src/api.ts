export async function api<T = any>(
  url: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const r = await fetch(url, {
    method,
    ...(body === undefined
      ? {}
      : body instanceof FormData
        ? { body }
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
  });
  const raw = await r.text();
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`HTTP ${r.status}: ${raw.slice(0, 500)}`);
  }
  if (!r.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : JSON.stringify(data, null, 2));
  }
  return data as T;
}

export const workspaceRoute = (id: string, sub: string) =>
  `/api/workspaces/${encodeURIComponent(id)}/${sub}`;

export const workspaceImageUrl = (id: string, relPath: string) =>
  `/api/workspaces/${encodeURIComponent(id)}/image?path=${encodeURIComponent(relPath)}`;

export const workspaceArtifactUrl = (id: string, relPath: string) =>
  `/api/workspaces/${encodeURIComponent(id)}/artifact?path=${encodeURIComponent(relPath)}`;
