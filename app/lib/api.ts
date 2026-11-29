export class ApiRequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
    /** Seconds until a 429 may be retried, from the Retry-After header. */
    public retryAfter?: number,
  ) {
    super(message ?? code);
  }
}

/**
 * Seconds from a `Retry-After` header, or undefined when it is missing, empty,
 * not a number or not positive (`Number("")` would read an empty one as 0).
 */
export function retryAfterHeader(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new ApiRequestError(
      res.status,
      body.error ?? `http_${res.status}`,
      body.message,
      retryAfterHeader(res.headers.get("retry-after")),
    );
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/**
 * POST a body and report how much of it has gone out, as a fraction from 0 to 1.
 * XMLHttpRequest rather than fetch, because fetch cannot report upload progress
 * and an export or a scanned document is big enough that a user deserves to see
 * it move. Errors come back as `api` throws them.
 */
export function uploadWithProgress<T>(
  url: string,
  body: Blob,
  contentType: string,
  onProgress: (fraction: number) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", url);
    request.setRequestHeader("content-type", contentType);
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    });
    request.addEventListener("load", () => {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(request.responseText);
      } catch {
        // A non-JSON error body falls through to the generic code below.
      }
      if (request.status >= 200 && request.status < 300) resolve(parsed as T);
      else {
        const error = parsed as { error?: string; message?: string } | null;
        reject(new ApiRequestError(request.status, error?.error ?? `http_${request.status}`, error?.message));
      }
    });
    request.addEventListener("error", () => reject(new Error("the upload failed")));
    request.addEventListener("abort", () => reject(new Error("the upload was cancelled")));
    onProgress(0);
    request.send(body);
  });
}
