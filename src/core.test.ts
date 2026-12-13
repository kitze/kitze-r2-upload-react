import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_IMAGE_MIME_TYPES,
  UploadTransferError,
  createHttpPresignClient,
  formatBytes,
  isActiveContentType,
  resolveUploadContentType,
  uploadToPresignedUrl,
  validateUploadFile,
  validateUploadFileWithDimensions,
} from "./core";

interface MockXhrState {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  status: number;
  responseText: string;
  responseHeaders: Record<string, string>;
  aborted: boolean;
  emitProgress: (loaded: number, total: number) => void;
  succeed: (status?: number, responseHeaders?: Record<string, string>) => void;
  failNetwork: () => void;
  timeout: () => void;
}

function createMockXhr() {
  const state: MockXhrState = {
    method: "",
    url: "",
    headers: {},
    body: null,
    status: 200,
    responseText: "",
    responseHeaders: {},
    aborted: false,
    emitProgress: () => {},
    succeed: () => {},
    failNetwork: () => {},
    timeout: () => {},
  };

  const xhr = {
    withCredentials: false,
    timeout: 0,
    status: 0,
    responseText: "",
    upload: {
      onprogress: null as ((event: ProgressEvent) => void) | null,
    },
    onload: null as (() => void) | null,
    onerror: null as (() => void) | null,
    ontimeout: null as (() => void) | null,
    onabort: null as (() => void) | null,
    open(method: string, url: string) {
      state.method = method;
      state.url = url;
    },
    setRequestHeader(key: string, value: string) {
      state.headers[key] = value;
    },
    getResponseHeader(key: string) {
      const lower = key.toLowerCase();
      for (const [k, v] of Object.entries(state.responseHeaders)) {
        if (k.toLowerCase() === lower) {
          return v;
        }
      }
      return null;
    },
    getAllResponseHeaders() {
      return Object.entries(state.responseHeaders)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\r\n");
    },
    send(body: unknown) {
      state.body = body;
    },
    abort() {
      state.aborted = true;
      xhr.onabort?.();
    },
  };

  state.emitProgress = (loaded, total) => {
    xhr.upload.onprogress?.({
      loaded,
      total,
      lengthComputable: total > 0,
    } as ProgressEvent);
  };
  state.succeed = (status = 200, responseHeaders = { ETag: '"abc123"' }) => {
    xhr.status = status;
    state.status = status;
    state.responseHeaders = responseHeaders;
    xhr.onload?.();
  };
  state.failNetwork = () => {
    xhr.onerror?.();
  };
  state.timeout = () => {
    xhr.ontimeout?.();
  };

  return { xhr: xhr as unknown as XMLHttpRequest, state };
}

describe("@kitze/r2-upload-react/core", () => {
  it("validates MIME allowlist, extension fallback, size bounds, and active types", () => {
    const png = new File([new Uint8Array(100)], "photo.png", { type: "image/png" });
    expect(
      validateUploadFile(png, { allowedTypes: DEFAULT_IMAGE_MIME_TYPES, maxBytes: 1024 }),
    ).toEqual({ valid: true, contentType: "image/png" });

    // Extension fallback for HEIC when browser reports empty MIME type.
    const heic = new File([new Uint8Array(50)], "IMG_001.HEIC", { type: "" });
    expect(resolveUploadContentType(heic)).toBe("image/heic");
    expect(
      validateUploadFile(heic, { allowedTypes: ["image/*"] }),
    ).toEqual({ valid: true, contentType: "image/heic" });

    // Empty file rejection.
    const empty = new File([], "empty.png", { type: "image/png" });
    const emptyResult = validateUploadFile(empty);
    expect(emptyResult.valid).toBe(false);
    if (!emptyResult.valid) {
      expect(emptyResult.error.code).toBe("EMPTY_FILE");
    }

    // Oversize file rejection.
    const huge = new File([new Uint8Array(2048)], "huge.png", { type: "image/png" });
    const hugeResult = validateUploadFile(huge, { maxBytes: 1024 });
    expect(hugeResult.valid).toBe(false);
    if (!hugeResult.valid) {
      expect(hugeResult.error.code).toBe("FILE_TOO_LARGE");
    }

    // Script-capable SVG blocked by default.
    expect(isActiveContentType("image/svg+xml; charset=utf-8")).toBe(true);
    const svg = new File(["<svg/>"], "xss.svg", { type: "image/svg+xml" });
    const svgResult = validateUploadFile(svg, { allowedTypes: ["image/*"] });
    expect(svgResult.valid).toBe(false);
    if (!svgResult.valid) {
      expect(svgResult.error.code).toBe("ACTIVE_CONTENT_TYPE");
    }

    expect(formatBytes(1536)).toBe("1.5 KB");
  });

  it("validates image dimensions via validateUploadFileWithDimensions", async () => {
    const img = new File([new Uint8Array(64)], "banner.webp", { type: "image/webp" });

    const tooSmall = await validateUploadFileWithDimensions(img, {
      minWidth: 800,
      readDimensions: async () => ({ width: 400, height: 200 }),
    });
    expect(tooSmall.valid).toBe(false);
    if (!tooSmall.valid) {
      expect(tooSmall.error.code).toBe("DIMENSIONS_TOO_SMALL");
    }

    const ok = await validateUploadFileWithDimensions(img, {
      minWidth: 800,
      maxWidth: 2000,
      readDimensions: async () => ({ width: 1200, height: 630 }),
    });
    expect(ok).toEqual({
      valid: true,
      contentType: "image/webp",
      dimensions: { width: 1200, height: 630 },
    });
  });

  it("streams real XHR progress, custom headers, and ETag via uploadToPresignedUrl", async () => {
    const { xhr, state } = createMockXhr();
    const file = new File([new Uint8Array(200)], "avatar.jpg", { type: "image/jpeg" });
    const percents: number[] = [];

    const promise = uploadToPresignedUrl({
      url: "https://r2.example.com/signed-put",
      file,
      contentType: "image/jpeg",
      headers: { "X-Custom": "1" },
      onProgress: (p) => percents.push(p.percent),
      xhrFactory: () => xhr,
    });

    state.emitProgress(50, 200);
    state.emitProgress(150, 200);
    state.succeed(200, { ETag: '"etag-999"' });

    const res = await promise;
    expect(state.method).toBe("PUT");
    expect(state.url).toBe("https://r2.example.com/signed-put");
    expect(state.headers["Content-Type"]).toBe("image/jpeg");
    expect(state.headers["X-Custom"]).toBe("1");
    expect(percents).toEqual([0, 25, 75, 100]);
    expect(res.etag).toBe('"etag-999"');
  });

  it("supports AbortSignal cancellation and HTTP error reporting", async () => {
    const { xhr, state } = createMockXhr();
    const controller = new AbortController();
    const file = new File([new Uint8Array(100)], "clip.mp4", { type: "video/mp4" });

    const promise = uploadToPresignedUrl({
      url: "https://r2.example.com/clip",
      file,
      signal: controller.signal,
      xhrFactory: () => xhr,
    });

    controller.abort();
    await expect(promise).rejects.toMatchObject({
      name: "UploadTransferError",
      code: "ABORTED",
    });
    expect(state.aborted).toBe(true);

    const mock2 = createMockXhr();
    const promise2 = uploadToPresignedUrl({
      url: "https://r2.example.com/fail",
      file,
      xhrFactory: () => mock2.xhr,
    });
    mock2.state.succeed(403);
    await expect(promise2).rejects.toBeInstanceOf(UploadTransferError);
  });

  it("normalizes camelCase and snake_case backend responses in createHttpPresignClient", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          upload_url: "https://r2.example.com/put/1",
          public_url: "https://cdn.example.com/avatar/1.png",
          object_key: "avatar/2026/12/1.png",
          public_id: "upl_123",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const presign = createHttpPresignClient("/api/uploads/presign", {
      fetchFn: fetchMock,
      headers: { "X-CSRF-Token": "tok" },
    });

    const file = new File([new Uint8Array(10)], "a.png", { type: "image/png" });
    const res = await presign(
      { file, fileName: "a.png", contentType: "image/png", size: 10, purpose: "avatar" },
      new AbortController().signal,
    );

    expect(res.uploadUrl).toBe("https://r2.example.com/put/1");
    expect(res.publicUrl).toBe("https://cdn.example.com/avatar/1.png");
    expect(res.key).toBe("avatar/2026/12/1.png");
    expect(res.publicId).toBe("upl_123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("settles uploadToPresignedUrl when progress callback throws and prevents send() on sync abort", async () => {
    const mock1 = createMockXhr();
    const file = new File([new Uint8Array(100)], "a.png", { type: "image/png" });
    const promise1 = uploadToPresignedUrl({
      url: "https://r2.example.com/put",
      file,
      onProgress: (p) => {
        if (p.percent === 100) {
          throw new Error("UI callback failed");
        }
      },
      xhrFactory: () => mock1.xhr,
    });
    mock1.state.succeed(200);
    await expect(promise1).resolves.toMatchObject({ status: 200 });

    const mock2 = createMockXhr();
    const sendSpy = vi.spyOn(mock2.xhr, "send");
    const ctrl = new AbortController();
    const promise2 = uploadToPresignedUrl({
      url: "https://r2.example.com/put",
      file,
      signal: ctrl.signal,
      onProgress: () => {
        ctrl.abort();
      },
      xhrFactory: () => mock2.xhr,
    });
    await expect(promise2).rejects.toMatchObject({ code: "ABORTED" });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("cleans up abort listener on synchronous XHR open/header/send failure and supports form-based POST", async () => {
    const file = new File([new Uint8Array(20)], "doc.png", { type: "image/png" });
    const ctrl = new AbortController();
    const mockErr = createMockXhr();
    mockErr.xhr.setRequestHeader = () => {
      throw new Error("Invalid header");
    };
    const abortSpy = vi.spyOn(mockErr.xhr, "abort");
    await expect(
      uploadToPresignedUrl({
        url: "https://r2.example.com/put",
        file,
        contentType: "image/png",
        signal: ctrl.signal,
        xhrFactory: () => mockErr.xhr,
      }),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    ctrl.abort();
    expect(abortSpy).not.toHaveBeenCalled();

    const mockPost = createMockXhr();
    const pPost = uploadToPresignedUrl({
      url: "https://r2.example.com/post",
      file,
      method: "POST",
      contentType: "image/png",
      fields: { key: "uploads/doc.png", policy: "abc" },
      xhrFactory: () => mockPost.xhr,
    });
    mockPost.state.succeed(204);
    await pPost;
    expect(mockPost.state.method).toBe("POST");
    expect(mockPost.state.headers["Content-Type"]).toBeUndefined();
    expect(mockPost.state.body).toBeInstanceOf(FormData);
    const fd = mockPost.state.body as FormData;
    expect(fd.get("key")).toBe("uploads/doc.png");
    expect(fd.get("policy")).toBe("abc");
    expect(fd.get("file")).toBe(file);
  });

  it("preserves abort and stream errors in createHttpPresignClient", async () => {
    const file = new File([new Uint8Array(10)], "a.png", { type: "image/png" });

    // Body read AbortError when signal is aborted
    const ctrl = new AbortController();
    const presignAbort = createHttpPresignClient("/presign", {
      fetchFn: async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            ctrl.abort();
            throw new DOMException("Aborted", "AbortError");
          },
        }) as unknown as Response,
    });
    await expect(
      presignAbort(
        { file, fileName: "a.png", contentType: "image/png", size: 10 },
        ctrl.signal,
      ),
    ).rejects.toMatchObject({ code: "ABORTED" });

    // Non-SyntaxError transport failure propagates
    const presignTypeErr = createHttpPresignClient("/presign", {
      fetchFn: async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new TypeError("Stream closed");
          },
        }) as unknown as Response,
    });
    await expect(
      presignTypeErr(
        { file, fileName: "a.png", contentType: "image/png", size: 10 },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(TypeError);

    // Invalid JSON on HTTP 200 reports invalid JSON, while HTTP 500 falls back to HTTP_ERROR
    const presignBadJson200 = createHttpPresignClient("/presign", {
      fetchFn: async () => new Response("not-json", { status: 200 }),
    });
    await expect(
      presignBadJson200(
        { file, fileName: "a.png", contentType: "image/png", size: 10 },
        new AbortController().signal,
      ),
    ).rejects.toThrow("invalid JSON");

    const presignBadJson500 = createHttpPresignClient("/presign", {
      fetchFn: async () => new Response("<html>500</html>", { status: 500 }),
    });
    await expect(
      presignBadJson500(
        { file, fileName: "a.png", contentType: "image/png", size: 10 },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "HTTP_ERROR", status: 500 });
  });
});
