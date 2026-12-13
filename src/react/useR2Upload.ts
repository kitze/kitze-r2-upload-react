import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  UploadTransferError,
  UploadValidationException,
  uploadToPresignedUrl,
  validateUploadFileWithDimensions,
  type ImageDimensions,
  type PresignRequest,
  type PresignResponse,
  type UploadValidationError,
  type UploadValidationOptions,
} from "../core";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export type R2UploadStatus =
  | "idle"
  | "queued"
  | "validating"
  | "presigning"
  | "uploading"
  | "confirming"
  | "success"
  | "error"
  | "aborted";

export interface R2UploadedFile {
  id: string;
  file: File;
  fileName: string;
  contentType: string;
  size: number;
  uploadUrl: string;
  publicUrl: string | null;
  key?: string;
  publicId?: string;
  etag: string | null;
  dimensions?: ImageDimensions;
  meta?: Record<string, unknown>;
}

export interface R2UploadResult<TConfirm = unknown> extends R2UploadedFile {
  confirmed?: TConfirm;
}

export interface R2UploadItem<TConfirm = unknown> {
  id: string;
  file: File;
  contentType: string;
  status: R2UploadStatus;
  /** Upload progress from `0` to `100`. */
  progress: number;
  result: R2UploadResult<TConfirm> | null;
  error: Error | null;
  validationError: UploadValidationError | null;
}

export interface UseR2UploadOptions<TConfirm = unknown> {
  /** Request a presigned PUT URL from your backend (Laravel Go/Rust/PHP, Next.js, Hono, etc.). */
  presign: (request: PresignRequest, signal: AbortSignal) => Promise<PresignResponse>;
  /** Optional post-upload confirmation hook (for example HEAD verification or DB ledger commit). */
  confirm?: (uploaded: R2UploadedFile, signal: AbortSignal) => Promise<TConfirm>;
  /** Optional upload purpose passed to `presign`. */
  purpose?: string;
  /** Client-side file validation rules (MIME allowlist, maxBytes, image dimensions). */
  validation?: UploadValidationOptions & {
    readDimensions?: (
      file: File,
      signal?: AbortSignal,
    ) => Promise<ImageDimensions>;
  };
  /** Max concurrent uploads for `uploadMany`. Default: `3`. */
  concurrency?: number;
  /** Optional XHR timeout in milliseconds. */
  timeoutMs?: number;
  /** Extra headers merged onto the presigned PUT request. */
  headers?: Record<string, string>;
  /** Optional XHR factory override for tests. */
  xhrFactory?: () => XMLHttpRequest;
  onUploadStart?: (item: R2UploadItem<TConfirm>) => void;
  onUploadProgress?: (item: R2UploadItem<TConfirm>) => void;
  onUploadComplete?: (item: R2UploadItem<TConfirm>) => void;
  onUploadError?: (item: R2UploadItem<TConfirm>) => void;
}

export interface UseR2UploadReturn<TConfirm = unknown> {
  /** All tracked upload items in insertion order. */
  items: R2UploadItem<TConfirm>[];
  /** Most recently created upload item, or `null`. */
  latest: R2UploadItem<TConfirm> | null;
  /** Aggregate status across tracked items. */
  status: "idle" | "uploading" | "success" | "error" | "aborted";
  /** Aggregate progress `0..100` across tracked items. */
  progress: number;
  /** `true` while any upload is queued, validating, presigning, uploading, or confirming. */
  isUploading: boolean;
  /** Latest successful upload result, or `null`. */
  result: R2UploadResult<TConfirm> | null;
  /** Latest error, or `null`. */
  error: Error | null;
  /** Upload a single file. Resolves to the result or `null` if validation/upload failed or aborted. */
  upload: (file: File) => Promise<R2UploadResult<TConfirm> | null>;
  /** Upload multiple files with bounded concurrency. */
  uploadMany: (
    files: File[] | FileList,
  ) => Promise<Array<R2UploadResult<TConfirm> | null>>;
  /** Abort a single in-flight upload by ID, or abort all in-flight uploads when omitted. */
  abort: (id?: string) => void;
  /** Remove a single item from `items` (aborting it first if active). */
  remove: (id: string) => void;
  /** Abort all in-flight uploads and clear all tracked items. */
  reset: () => void;
}

let uploadCounter = 0;

function createUploadId(): string {
  uploadCounter += 1;
  return `r2u_${Date.now().toString(36)}_${uploadCounter}`;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof UploadTransferError && error.code === "ABORTED") {
    return true;
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  return false;
}

function isActiveStatus(status: R2UploadStatus): boolean {
  return (
    status === "queued" ||
    status === "validating" ||
    status === "presigning" ||
    status === "uploading" ||
    status === "confirming"
  );
}

function notifyObserver<T>(
  callback: ((value: T) => void) | undefined,
  value: T,
): void {
  if (!callback) {
    return;
  }
  try {
    void Promise.resolve(callback(value)).catch(() => {
      // Isolate observer rejections from upload state transitions.
    });
  } catch {
    // Isolate observer exceptions from upload state transitions.
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(new UploadTransferError("ABORTED", "Upload aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new UploadTransferError("ABORTED", "Upload aborted."));
    };

    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * React hook for direct-to-R2/S3 presigned uploads with client-side validation,
 * real XHR upload progress, per-file abort, batch concurrency, and optional
 * server confirmation.
 */
export function useR2Upload<TConfirm = unknown>(
  options: UseR2UploadOptions<TConfirm>,
): UseR2UploadReturn<TConfirm> {
  const [items, setItems] = useState<R2UploadItem<TConfirm>[]>([]);
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const generationRef = useRef(0);
  const optionsRef = useRef(options);

  useIsomorphicLayoutEffect(() => {
    optionsRef.current = options;
  }, [options]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      for (const controller of controllersRef.current.values()) {
        controller.abort();
      }
      controllersRef.current.clear();
    };
  }, []);

  const updateItem = useCallback(
    (
      id: string,
      patch:
        | Partial<R2UploadItem<TConfirm>>
        | ((current: R2UploadItem<TConfirm>) => R2UploadItem<TConfirm>),
    ): void => {
      if (!mountedRef.current) {
        return;
      }
      setItems((previous) =>
        previous.map((item) => {
          if (item.id !== id) {
            return item;
          }
          return typeof patch === "function" ? patch(item) : { ...item, ...patch };
        }),
      );
    },
    [],
  );

  const runUpload = useCallback(
    async (
      file: File,
      existingEntry?: {
        id: string;
        controller: AbortController;
        initialItem: R2UploadItem<TConfirm>;
      },
    ): Promise<R2UploadResult<TConfirm> | null> => {
      if (!mountedRef.current) {
        return null;
      }

      const config = optionsRef.current;
      const id = existingEntry?.id ?? createUploadId();
      const controller = existingEntry?.controller ?? new AbortController();

      if (controller.signal.aborted) {
        updateItem(id, { status: "aborted", error: null });
        controllersRef.current.delete(id);
        return null;
      }

      controllersRef.current.set(id, controller);

      let snapshot: R2UploadItem<TConfirm> = existingEntry
        ? { ...existingEntry.initialItem, status: "validating" }
        : {
            id,
            file,
            contentType: file.type || "application/octet-stream",
            status: "validating",
            progress: 0,
            result: null,
            error: null,
            validationError: null,
          };

      if (existingEntry) {
        updateItem(id, { ...snapshot });
      } else if (mountedRef.current) {
        setItems((previous) => [...previous, { ...snapshot }]);
      }

      try {
        notifyObserver(optionsRef.current.onUploadStart, { ...snapshot });

        const validationResult = await raceWithAbort(
          validateUploadFileWithDimensions(file, {
            ...config.validation,
            signal: controller.signal,
          }),
          controller.signal,
        );

        if (controller.signal.aborted) {
          snapshot = { ...snapshot, status: "aborted", error: null };
          updateItem(id, { ...snapshot });
          return null;
        }

        if (!validationResult.valid) {
          const err = new UploadValidationException(validationResult.error);
          snapshot = {
            ...snapshot,
            contentType: validationResult.contentType ?? snapshot.contentType,
            status: "error",
            error: err,
            validationError: validationResult.error,
          };
          updateItem(id, { ...snapshot });
          notifyObserver(optionsRef.current.onUploadError, { ...snapshot });
          return null;
        }

        const contentType = validationResult.contentType;
        snapshot = { ...snapshot, contentType, status: "presigning" };
        updateItem(id, { ...snapshot });

        const presigned = await raceWithAbort(
          config.presign(
            {
              file,
              fileName: file.name,
              contentType,
              size: file.size,
              purpose: config.purpose,
            },
            controller.signal,
          ),
          controller.signal,
        );

        if (controller.signal.aborted) {
          snapshot = { ...snapshot, status: "aborted", error: null };
          updateItem(id, { ...snapshot });
          return null;
        }

        snapshot = { ...snapshot, status: "uploading", progress: 0 };
        updateItem(id, { ...snapshot });

        const transfer = await uploadToPresignedUrl({
          url: presigned.uploadUrl,
          file,
          method: presigned.method ?? "PUT",
          contentType,
          headers: {
            ...(config.headers ?? {}),
            ...(presigned.headers ?? {}),
          },
          fields: presigned.fields,
          timeoutMs: config.timeoutMs,
          signal: controller.signal,
          xhrFactory: config.xhrFactory,
          onProgress: (p) => {
            if (!mountedRef.current || controller.signal.aborted) {
              return;
            }
            snapshot = {
              ...snapshot,
              contentType,
              status: "uploading",
              progress: p.percent,
            };
            updateItem(id, { progress: p.percent });
            notifyObserver(optionsRef.current.onUploadProgress, { ...snapshot });
          },
        });

        if (controller.signal.aborted) {
          snapshot = { ...snapshot, status: "aborted", error: null };
          updateItem(id, { ...snapshot });
          return null;
        }

        const uploaded: R2UploadedFile = {
          id,
          file,
          fileName: file.name,
          contentType,
          size: file.size,
          uploadUrl: presigned.uploadUrl,
          publicUrl: presigned.publicUrl ?? null,
          key: presigned.key,
          publicId: presigned.publicId,
          etag: transfer.etag,
          dimensions: validationResult.dimensions,
          meta: presigned.meta,
        };

        let confirmed: TConfirm | undefined;
        if (config.confirm) {
          snapshot = { ...snapshot, status: "confirming", progress: 100 };
          updateItem(id, { ...snapshot });
          confirmed = await raceWithAbort(
            config.confirm(uploaded, controller.signal),
            controller.signal,
          );
          if (controller.signal.aborted) {
            snapshot = { ...snapshot, status: "aborted", error: null };
            updateItem(id, { ...snapshot });
            return null;
          }
        }

        const finalResult: R2UploadResult<TConfirm> = {
          ...uploaded,
          ...(confirmed !== undefined ? { confirmed } : {}),
        };

        snapshot = {
          ...snapshot,
          contentType,
          status: "success",
          progress: 100,
          result: finalResult,
          error: null,
          validationError: null,
        };

        updateItem(id, { ...snapshot });
        notifyObserver(optionsRef.current.onUploadComplete, { ...snapshot });
        return finalResult;
      } catch (caught) {
        if (isAbortError(caught, controller.signal)) {
          snapshot = { ...snapshot, status: "aborted", error: null };
          updateItem(id, { ...snapshot });
          return null;
        }
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        snapshot = {
          ...snapshot,
          status: "error",
          error: err,
        };
        updateItem(id, { ...snapshot });
        notifyObserver(optionsRef.current.onUploadError, { ...snapshot });
        return null;
      } finally {
        controllersRef.current.delete(id);
      }
    },
    [updateItem],
  );

  const upload = useCallback(
    async (file: File): Promise<R2UploadResult<TConfirm> | null> =>
      runUpload(file),
    [runUpload],
  );

  const uploadMany = useCallback(
    async (
      files: File[] | FileList,
    ): Promise<Array<R2UploadResult<TConfirm> | null>> => {
      const list = Array.from(files);
      if (list.length === 0 || !mountedRef.current) {
        return list.map(() => null);
      }
      const requested = optionsRef.current.concurrency ?? 3;
      const concurrency = Number.isFinite(requested)
        ? Math.max(1, Math.floor(requested))
        : 3;
      const generation = generationRef.current;

      const entries = list.map((file) => {
        const id = createUploadId();
        const controller = new AbortController();
        controllersRef.current.set(id, controller);
        const initialItem: R2UploadItem<TConfirm> = {
          id,
          file,
          contentType: file.type || "application/octet-stream",
          status: "queued",
          progress: 0,
          result: null,
          error: null,
          validationError: null,
        };
        return { id, file, controller, initialItem };
      });

      if (mountedRef.current) {
        setItems((previous) => [
          ...previous,
          ...entries.map((entry) => entry.initialItem),
        ]);
      }

      const results = new Array<R2UploadResult<TConfirm> | null>(list.length).fill(null);
      let cursor = 0;

      const worker = async () => {
        while (
          mountedRef.current &&
          generation === generationRef.current &&
          cursor < entries.length
        ) {
          const index = cursor;
          cursor += 1;
          const entry = entries[index];
          if (entry) {
            results[index] = await runUpload(entry.file, entry);
          }
        }
      };

      const workerCount = Math.min(concurrency, entries.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      // Clean up any remaining unstarted controllers if aborted/reset mid-batch.
      for (const entry of entries) {
        controllersRef.current.delete(entry.id);
      }

      return results;
    },
    [runUpload],
  );

  const abort = useCallback(
    (id?: string) => {
      if (id !== undefined) {
        const controller = controllersRef.current.get(id);
        if (controller) {
          controller.abort();
          controllersRef.current.delete(id);
        }
        updateItem(id, (item) =>
          isActiveStatus(item.status) ? { ...item, status: "aborted", error: null } : item,
        );
        return;
      }
      generationRef.current += 1;
      for (const [activeId, controller] of controllersRef.current.entries()) {
        controller.abort();
        controllersRef.current.delete(activeId);
      }
      if (mountedRef.current) {
        setItems((previous) =>
          previous.map((item) =>
            isActiveStatus(item.status)
              ? { ...item, status: "aborted", error: null }
              : item,
          ),
        );
      }
    },
    [updateItem],
  );

  const remove = useCallback((id: string) => {
    const controller = controllersRef.current.get(id);
    if (controller) {
      controller.abort();
      controllersRef.current.delete(id);
    }
    if (mountedRef.current) {
      setItems((previous) => previous.filter((item) => item.id !== id));
    }
  }, []);

  const reset = useCallback(() => {
    generationRef.current += 1;
    for (const controller of controllersRef.current.values()) {
      controller.abort();
    }
    controllersRef.current.clear();
    if (mountedRef.current) {
      setItems([]);
    }
  }, []);

  const derived = useMemo(() => {
    const latest = items.length > 0 ? (items[items.length - 1] ?? null) : null;
    const isUploading = items.some((item) => isActiveStatus(item.status));

    let status: "idle" | "uploading" | "success" | "error" | "aborted" = "idle";
    if (isUploading) {
      status = "uploading";
    } else if (items.some((item) => item.status === "error")) {
      status = "error";
    } else if (items.some((item) => item.status === "aborted")) {
      status = "aborted";
    } else if (items.length > 0) {
      status = "success";
    }

    let progress = 0;
    if (items.length > 0) {
      const totalBytes = items.reduce(
        (sum, item) => sum + Math.max(0, item.file.size),
        0,
      );
      if (totalBytes > 0) {
        const completedBytes = items.reduce(
          (sum, item) => sum + (Math.max(0, item.file.size) * item.progress) / 100,
          0,
        );
        progress = Math.round((completedBytes / totalBytes) * 100);
      } else {
        progress = Math.round(
          items.reduce((sum, item) => sum + item.progress, 0) / items.length,
        );
      }
    }

    let result: R2UploadResult<TConfirm> | null = null;
    let error: Error | null = null;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (!item) {
        continue;
      }
      if (!result && item.result) {
        result = item.result;
      }
      if (!error && item.error) {
        error = item.error;
      }
      if (result && error) {
        break;
      }
    }

    return { latest, isUploading, status, progress, result, error };
  }, [items]);

  return {
    items,
    latest: derived.latest,
    status: derived.status,
    progress: derived.progress,
    isUploading: derived.isUploading,
    result: derived.result,
    error: derived.error,
    upload,
    uploadMany,
    abort,
    remove,
    reset,
  };
}
