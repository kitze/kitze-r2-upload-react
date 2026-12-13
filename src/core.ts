export const DEFAULT_IMAGE_MIME_TYPES = [
  "image/avif",
  "image/gif",
  "image/heic",
  "image/heic-sequence",
  "image/heif",
  "image/heif-sequence",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export const STATIC_IMAGE_MIME_TYPES = [
  "image/avif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export const DEFAULT_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/quicktime",
  "video/webm",
] as const;

export const IMAGE_MEDIA_ACCEPT = "image/*,.heic,.heif";
export const STATIC_IMAGE_ACCEPT =
  "image/avif,image/heic,image/heif,image/jpeg,image/png,image/webp,.heic,.heif";
export const MEDIA_ACCEPT = `${IMAGE_MEDIA_ACCEPT},video/*`;

export const DEFAULT_MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MiB

export const ACTIVE_CONTENT_TYPES = [
  "image/svg+xml",
  "text/html",
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
  "text/xsl",
  "application/xslt+xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/ecmascript",
] as const;

const ACTIVE_TYPE_SET = new Set<string>(ACTIVE_CONTENT_TYPES);

const DEFAULT_EXTENSION_MAP: Readonly<Record<string, string>> = {
  avif: "image/avif",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  mov: "video/quicktime",
  mp4: "video/mp4",
  pdf: "application/pdf",
  png: "image/png",
  svg: "image/svg+xml",
  webm: "video/webm",
  webp: "image/webp",
};

export type UploadValidationErrorCode =
  | "EMPTY_FILE"
  | "FILE_TOO_LARGE"
  | "UNSUPPORTED_TYPE"
  | "ACTIVE_CONTENT_TYPE"
  | "DIMENSIONS_TOO_SMALL"
  | "DIMENSIONS_TOO_LARGE"
  | "INVALID_IMAGE";

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface UploadValidationError {
  code: UploadValidationErrorCode;
  message: string;
  fileName: string;
  contentType?: string | null;
  maxBytes?: number;
  actualBytes?: number;
  width?: number;
  height?: number;
}

export interface UploadValidationOptions {
  /** Allowed MIME types (exact strings like `"image/png"` or wildcards like `"image/*"`). */
  allowedTypes?: readonly string[];
  /** Maximum file size in bytes. Default: 15 MiB (`15 * 1024 * 1024`). */
  maxBytes?: number;
  /** Whether 0-byte files are accepted. Default: `false`. */
  allowEmpty?: boolean;
  /** Block script-capable MIME types such as `image/svg+xml` and `text/html`. Default: `true`. */
  rejectActiveTypes?: boolean;
  /** Optional custom file extension -> MIME map used when `file.type` is empty. */
  extensionMap?: Readonly<Record<string, string>>;
  /** Optional minimum image width in pixels (used by `validateUploadFileWithDimensions`). */
  minWidth?: number;
  /** Optional minimum image height in pixels (used by `validateUploadFileWithDimensions`). */
  minHeight?: number;
  /** Optional maximum image width in pixels (used by `validateUploadFileWithDimensions`). */
  maxWidth?: number;
  /** Optional maximum image height in pixels (used by `validateUploadFileWithDimensions`). */
  maxHeight?: number;
}

export type UploadValidationResult =
  | {
      valid: true;
      contentType: string;
      dimensions?: ImageDimensions;
    }
  | {
      valid: false;
      error: UploadValidationError;
      contentType: string | null;
    };

export class UploadValidationException extends Error {
  readonly code: UploadValidationErrorCode;
  readonly details: UploadValidationError;

  constructor(details: UploadValidationError) {
    super(details.message);
    this.name = "UploadValidationException";
    this.code = details.code;
    this.details = details;
  }
}

export function normalizeMimeType(mime: string): string {
  return mime.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function isActiveContentType(mime: string): boolean {
  return ACTIVE_TYPE_SET.has(normalizeMimeType(mime));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const rounded = value >= 10 || idx === 0 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${units[idx]}`;
}

export function resolveUploadContentType(
  file: Pick<File, "name" | "type">,
  extensionMap?: Readonly<Record<string, string>>,
): string | null {
  const normalized = normalizeMimeType(file.type);
  if (normalized && normalized !== "application/octet-stream") {
    return normalized;
  }
  const dotIndex = file.name.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < file.name.length - 1) {
    const ext = file.name.slice(dotIndex + 1).toLowerCase();
    const mapped = extensionMap?.[ext] ?? DEFAULT_EXTENSION_MAP[ext];
    if (mapped) {
      return normalizeMimeType(mapped);
    }
  }
  return normalized || null;
}

function matchesAllowedType(contentType: string, allowedTypes: readonly string[]): boolean {
  for (const rawPattern of allowedTypes) {
    const pattern = normalizeMimeType(rawPattern);
    if (!pattern) {
      continue;
    }
    if (pattern === "*" || pattern === "*/*") {
      return true;
    }
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1);
      if (contentType.startsWith(prefix)) {
        return true;
      }
      continue;
    }
    if (contentType === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Validates file size, MIME allowlist (with extension fallback for HEIC/AVIF),
 * and active-content-type XSS guards synchronously.
 */
export function validateUploadFile(
  file: Pick<File, "name" | "size" | "type">,
  options: UploadValidationOptions = {},
): UploadValidationResult {
  const {
    allowedTypes,
    maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
    allowEmpty = false,
    rejectActiveTypes = true,
    extensionMap,
  } = options;

  const contentType = resolveUploadContentType(file, extensionMap);

  if (!allowEmpty && file.size <= 0) {
    return {
      valid: false,
      contentType,
      error: {
        code: "EMPTY_FILE",
        message: `${file.name} is empty.`,
        fileName: file.name,
        contentType,
        actualBytes: file.size,
      },
    };
  }

  if (maxBytes > 0 && file.size > maxBytes) {
    return {
      valid: false,
      contentType,
      error: {
        code: "FILE_TOO_LARGE",
        message: `${file.name} exceeds the maximum size of ${formatBytes(maxBytes)}.`,
        fileName: file.name,
        contentType,
        maxBytes,
        actualBytes: file.size,
      },
    };
  }

  if (contentType && rejectActiveTypes && isActiveContentType(contentType)) {
    return {
      valid: false,
      contentType,
      error: {
        code: "ACTIVE_CONTENT_TYPE",
        message: `${file.name} uses a blocked active content type (${contentType}).`,
        fileName: file.name,
        contentType,
      },
    };
  }

  if (allowedTypes && allowedTypes.length > 0) {
    if (!contentType || !matchesAllowedType(contentType, allowedTypes)) {
      return {
        valid: false,
        contentType,
        error: {
          code: "UNSUPPORTED_TYPE",
          message: `${file.name} is not a supported file type.`,
          fileName: file.name,
          contentType,
        },
      };
    }
  }

  return {
    valid: true,
    contentType: contentType ?? "application/octet-stream",
  };
}

export interface ImageDimensionsOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Measures natural pixel dimensions of an image Blob/File in browser environments.
 */
export function getImageDimensions(
  file: Blob,
  options: ImageDimensionsOptions = {},
): Promise<ImageDimensions> {
  const { signal, timeoutMs } = options;

  if (signal?.aborted) {
    return Promise.reject(
      new UploadTransferError("ABORTED", "Image dimension inspection aborted."),
    );
  }

  return new Promise((resolve, reject) => {
    if (
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function" ||
      typeof Image === "undefined"
    ) {
      reject(new Error("Image dimension inspection requires a browser environment."));
      return;
    }

    const img = new Image();
    const objectUrl = URL.createObjectURL(file);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      img.onload = null;
      img.onerror = null;
      URL.revokeObjectURL(objectUrl);
    };

    const finishResolve = (dims: ImageDimensions) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(dims);
    };

    const finishReject = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      finishReject(
        new UploadTransferError("ABORTED", "Image dimension inspection aborted."),
      );
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        finishReject(
          new UploadTransferError("TIMEOUT", "Image dimension inspection timed out."),
        );
      }, timeoutMs);
    }

    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width > 0 && height > 0) {
        finishResolve({ width, height });
      } else {
        finishReject(new Error("Could not read image dimensions."));
      }
    };

    img.onerror = () => {
      finishReject(new Error("File is not a readable image."));
    };

    try {
      img.src = objectUrl;
    } catch (cause) {
      finishReject(
        cause instanceof Error ? cause : new Error("Could not load image."),
      );
    }
  });
}

export async function validateUploadFileWithDimensions(
  file: File,
  options: UploadValidationOptions & {
    readDimensions?: (
      file: File,
      signal?: AbortSignal,
    ) => Promise<ImageDimensions>;
    signal?: AbortSignal;
  } = {},
): Promise<UploadValidationResult> {
  if (options.signal?.aborted) {
    throw new UploadTransferError("ABORTED", "Upload aborted.");
  }

  const base = validateUploadFile(file, options);
  if (!base.valid) {
    return base;
  }

  const hasDimensionRules =
    options.minWidth !== undefined ||
    options.minHeight !== undefined ||
    options.maxWidth !== undefined ||
    options.maxHeight !== undefined;

  if (!hasDimensionRules || !base.contentType.startsWith("image/")) {
    return base;
  }

  let dimensions: ImageDimensions;
  try {
    dimensions = options.readDimensions
      ? await options.readDimensions(file, options.signal)
      : await getImageDimensions(file, { signal: options.signal });
  } catch (caught) {
    if (
      options.signal?.aborted ||
      (caught instanceof UploadTransferError && caught.code === "ABORTED")
    ) {
      throw caught instanceof Error
        ? caught
        : new UploadTransferError("ABORTED", "Upload aborted.");
    }
    return {
      valid: false,
      contentType: base.contentType,
      error: {
        code: "INVALID_IMAGE",
        message: `${file.name} could not be decoded as a valid image.`,
        fileName: file.name,
        contentType: base.contentType,
      },
    };
  }

  if (
    (options.minWidth !== undefined && dimensions.width < options.minWidth) ||
    (options.minHeight !== undefined && dimensions.height < options.minHeight)
  ) {
    return {
      valid: false,
      contentType: base.contentType,
      error: {
        code: "DIMENSIONS_TOO_SMALL",
        message: `${file.name} (${dimensions.width}x${dimensions.height}) is smaller than the minimum required dimensions.`,
        fileName: file.name,
        contentType: base.contentType,
        width: dimensions.width,
        height: dimensions.height,
      },
    };
  }

  if (
    (options.maxWidth !== undefined && dimensions.width > options.maxWidth) ||
    (options.maxHeight !== undefined && dimensions.height > options.maxHeight)
  ) {
    return {
      valid: false,
      contentType: base.contentType,
      error: {
        code: "DIMENSIONS_TOO_LARGE",
        message: `${file.name} (${dimensions.width}x${dimensions.height}) exceeds the maximum allowed dimensions.`,
        fileName: file.name,
        contentType: base.contentType,
        width: dimensions.width,
        height: dimensions.height,
      },
    };
  }

  return {
    valid: true,
    contentType: base.contentType,
    dimensions,
  };
}

export interface UploadProgress {
  loaded: number;
  total: number;
  /** Integer percentage in `[0, 100]`. */
  percent: number;
}

export type UploadTransferErrorCode =
  | "ABORTED"
  | "HTTP_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT";

export class UploadTransferError extends Error {
  readonly code: UploadTransferErrorCode;
  readonly status?: number;
  readonly responseText?: string;

  constructor(
    code: UploadTransferErrorCode,
    message: string,
    extra?: { status?: number; responseText?: string },
  ) {
    super(message);
    this.name = "UploadTransferError";
    this.code = code;
    this.status = extra?.status;
    this.responseText = extra?.responseText;
  }
}

export interface UploadToPresignedUrlOptions {
  url: string;
  file: Blob | File;
  method?: "PUT" | "POST";
  contentType?: string;
  headers?: Record<string, string>;
  /** Optional policy fields for S3/R2 form-based presigned POST (`multipart/form-data`). */
  fields?: Record<string, string>;
  withCredentials?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
  /** Optional factory override for unit testing or custom XHR transport. */
  xhrFactory?: () => XMLHttpRequest;
}

export interface UploadToPresignedUrlResult {
  status: number;
  etag: string | null;
  headers: Record<string, string>;
}

function parseResponseHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!raw) {
    return headers;
  }
  for (const line of raw.trim().split(/\r?\n/)) {
    const sep = line.indexOf(":");
    if (sep <= 0) {
      continue;
    }
    const key = line.slice(0, sep).trim().toLowerCase();
    const val = line.slice(sep + 1).trim();
    if (key) {
      headers[key] = val;
    }
  }
  return headers;
}

/**
 * Uploads a Blob/File directly to a presigned R2/S3 URL via `XMLHttpRequest`
 * with real upload progress events, custom headers, timeout, and `AbortSignal`.
 */
export function uploadToPresignedUrl(
  options: UploadToPresignedUrlOptions,
): Promise<UploadToPresignedUrlResult> {
  const {
    url,
    file,
    method = "PUT",
    contentType,
    headers,
    fields,
    withCredentials = false,
    timeoutMs,
    signal,
    onProgress,
    xhrFactory,
  } = options;

  if (signal?.aborted) {
    return Promise.reject(new UploadTransferError("ABORTED", "Upload aborted."));
  }

  return new Promise((resolve, reject) => {
    const xhr = xhrFactory ? xhrFactory() : new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: UploadTransferError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (result: UploadToPresignedUrlResult) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const notifyProgress = (progress: UploadProgress) => {
      if (!onProgress) {
        return;
      }
      try {
        onProgress(progress);
      } catch {
        // Isolate progress callback errors so transport settlement never hangs.
      }
    };

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore abort errors
      }
      fail(new UploadTransferError("ABORTED", "Upload aborted."));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      xhr.open(method, url, true);
      xhr.withCredentials = withCredentials;

      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        xhr.timeout = timeoutMs;
      }

      const isFormPost = method === "POST" && fields !== undefined;
      const headerMap = new Map<string, [string, string]>();
      if (contentType && !isFormPost) {
        headerMap.set("content-type", ["Content-Type", contentType]);
      }
      if (headers) {
        for (const [key, value] of Object.entries(headers)) {
          if (isFormPost && key.toLowerCase() === "content-type") {
            continue;
          }
          headerMap.set(key.toLowerCase(), [key, value]);
        }
      }
      for (const [, [key, value]] of headerMap) {
        xhr.setRequestHeader(key, value);
      }

      if (xhr.upload) {
        xhr.upload.onprogress = (event) => {
          if (settled) {
            return;
          }
          const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
          const loaded = Math.min(event.loaded, total || event.loaded);
          const percent =
            total > 0 ? Math.min(100, Math.max(0, Math.round((loaded / total) * 100))) : 0;
          notifyProgress({ loaded, total, percent });
        };
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          notifyProgress({ loaded: file.size, total: file.size, percent: 100 });
          const rawHeaders =
            typeof xhr.getAllResponseHeaders === "function"
              ? xhr.getAllResponseHeaders()
              : "";
          const parsedHeaders = parseResponseHeaders(rawHeaders);
          const etag =
            (typeof xhr.getResponseHeader === "function"
              ? xhr.getResponseHeader("ETag")
              : null) ??
            parsedHeaders["etag"] ??
            null;
          succeed({
            status: xhr.status,
            etag,
            headers: parsedHeaders,
          });
          return;
        }

        fail(
          new UploadTransferError(
            "HTTP_ERROR",
            `Upload failed with HTTP ${xhr.status}.`,
            {
              status: xhr.status,
              responseText: typeof xhr.responseText === "string" ? xhr.responseText : undefined,
            },
          ),
        );
      };

      xhr.onerror = () => {
        fail(new UploadTransferError("NETWORK_ERROR", "Network error during upload."));
      };

      xhr.ontimeout = () => {
        fail(new UploadTransferError("TIMEOUT", "Upload timed out."));
      };

      xhr.onabort = () => {
        fail(new UploadTransferError("ABORTED", "Upload aborted."));
      };

      notifyProgress({ loaded: 0, total: file.size, percent: 0 });

      if (settled || signal?.aborted) {
        if (!settled) {
          onAbort();
        }
        return;
      }

      if (isFormPost) {
        const formData = new FormData();
        for (const [key, value] of Object.entries(fields)) {
          formData.append(key, value);
        }
        formData.append("file", file);
        xhr.send(formData);
      } else {
        xhr.send(file);
      }
    } catch (cause) {
      fail(
        new UploadTransferError(
          "NETWORK_ERROR",
          cause instanceof Error ? cause.message : "Could not initialize upload.",
        ),
      );
    }
  });
}

export interface PresignRequest {
  file: File;
  fileName: string;
  contentType: string;
  size: number;
  purpose?: string;
}

export interface PresignResponse {
  uploadUrl: string;
  publicUrl?: string | null;
  key?: string;
  publicId?: string;
  method?: "PUT" | "POST";
  headers?: Record<string, string>;
  /** Optional policy fields for S3/R2 form-based presigned POST. */
  fields?: Record<string, string>;
  expiresAt?: string | number;
  meta?: Record<string, unknown>;
}

export interface HttpPresignClientOptions {
  /** HTTP method. Default: `"POST"`. */
  method?: "POST" | "PUT";
  /** Additional request headers (for example CSRF tokens or Authorization). */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Fetch credentials mode. Default: `"same-origin"`. */
  credentials?: RequestCredentials;
  /** Extra JSON fields merged into the presign request body. */
  extraBody?: Record<string, unknown>;
  /** Optional custom `fetch` implementation. */
  fetchFn?: typeof fetch;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Convenience presign client compatible with `laravel-go-r2-uploads`,
 * `laravel-rust-r2-uploads`, Laravel Flysystem controllers, and custom APIs.
 * Normalizes both camelCase (`uploadUrl`, `publicUrl`, `publicId`) and
 * snake_case (`upload_url`, `public_url`, `public_id`, `object_key`) payloads.
 */
export function createHttpPresignClient(
  endpoint: string,
  options: HttpPresignClientOptions = {},
): (request: PresignRequest, signal: AbortSignal) => Promise<PresignResponse> {
  const {
    method = "POST",
    headers,
    credentials = "same-origin",
    extraBody,
    fetchFn = globalThis.fetch,
  } = options;

  return async (request: PresignRequest, signal: AbortSignal) => {
    const resolvedHeaders =
      typeof headers === "function" ? headers() : (headers ?? {});

    const response = await fetchFn(endpoint, {
      method,
      credentials,
      signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...resolvedHeaders,
      },
      body: JSON.stringify({
        fileName: request.fileName,
        contentType: request.contentType,
        size: request.size,
        ...(request.purpose ? { purpose: request.purpose } : {}),
        ...(extraBody ?? {}),
      }),
    });

    let data: Record<string, unknown> | null;
    try {
      const parsed = (await response.json()) as unknown;
      data =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
    } catch (error) {
      if (signal.aborted) {
        throw new UploadTransferError("ABORTED", "Presign request aborted.");
      }
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      if (response.ok) {
        throw new Error("Presign response contained invalid JSON.");
      }
      data = null;
    }

    if (!response.ok) {
      const msg =
        asString(data?.["error"]) ??
        asString(data?.["message"]) ??
        `Could not presign upload (HTTP ${response.status}).`;
      throw new UploadTransferError("HTTP_ERROR", msg, { status: response.status });
    }

    const uploadUrl =
      asString(data?.["uploadUrl"]) ??
      asString(data?.["upload_url"]) ??
      asString(data?.["url"]);

    if (!uploadUrl) {
      throw new Error("Presign response did not include an uploadUrl.");
    }

    const publicUrl =
      asString(data?.["publicUrl"]) ?? asString(data?.["public_url"]) ?? null;
    const key =
      asString(data?.["key"]) ?? asString(data?.["object_key"]) ?? asString(data?.["objectKey"]);
    const publicId =
      asString(data?.["publicId"]) ?? asString(data?.["public_id"]);
    const rawHeaders = data?.["headers"];
    const presignHeaders =
      rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)
        ? (rawHeaders as Record<string, string>)
        : undefined;
    const rawFields = data?.["fields"];
    const presignFields =
      rawFields && typeof rawFields === "object" && !Array.isArray(rawFields)
        ? (rawFields as Record<string, string>)
        : undefined;

    return {
      uploadUrl,
      publicUrl,
      key,
      publicId,
      method: data?.["method"] === "POST" ? "POST" : "PUT",
      headers: presignHeaders,
      ...(presignFields ? { fields: presignFields } : {}),
      expiresAt:
        typeof data?.["expiresAt"] === "string" || typeof data?.["expiresAt"] === "number"
          ? data["expiresAt"]
          : typeof data?.["expires_at"] === "string" || typeof data?.["expires_at"] === "number"
            ? data["expires_at"]
            : undefined,
      meta: data ?? undefined,
    };
  };
}
