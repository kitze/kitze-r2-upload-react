import { useCallback, useEffect, useMemo, useRef, useState } from "react";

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

export type R2UploadStatus =
  | "idle"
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
    readDimensions?: (file: File) => Promise<ImageDimensions>;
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
  /** `true` while any upload is validating, presigning, uploading, or confirming. */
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
    status === "validating" ||
    status === "presigning" ||
    status === "uploading" ||
    status === "confirming"
  );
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
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
    ): R2UploadItem<TConfirm> | null => {
      if (!mountedRef.current) {
        return null;
      }
      let updated: R2UploadItem<TConfirm> | null = null;
      setItems((previous) =>
        previous.map((item) => {
          if (item.id !== id) {
            return item;
          }
          updated =
            typeof patch === "function" ? patch(item) : { ...item, ...patch };
          return updated;
        }),
      );
      return updated;
    },
    [],
  );

  const upload = useCallback(
    async (file: File): Promise<R2UploadResult<TConfirm> | null> => {
      const id = createUploadId();
      const controller = new AbortController();
      controllersRef.current.set(id, controller);

      const initialItem: R2UploadItem<TConfirm> = {
        id,
        file,
        contentType: file.type || "application/octet-stream",
        status: "validating",
        progress: 0,
        result: null,
        error: null,
        validationError: null,
      };

      if (mountedRef.current) {
        setItems((previous) => [...previous, initialItem]);
      }
      optionsRef.current.onUploadStart?.(initialItem);

      try {
        const validationResult = await validateUploadFileWithDimensions(
          file,
          optionsRef.current.validation,
        );

        if (controller.signal.aborted) {
          updateItem(id, { status: "aborted", error: null });
          return null;
        }

        if (!validationResult.valid) {
          const err = new UploadValidationException(validationResult.error);
          const failedItem: R2UploadItem<TConfirm> = {
            ...initialItem,
            contentType: validationResult.contentType ?? initialItem.contentType,
            status: "error",
            error: err,
            validationError: validationResult.error,
          };
          updateItem(id, failedItem);
          optionsRef.current.onUploadError?.(failedItem);
          return null;
        }

        const contentType = validationResult.contentType;
        updateItem(id, { contentType, status: "presigning" });

        const presigned = await optionsRef.current.presign(
          {
            file,
            fileName: file.name,
            contentType,
            size: file.size,
            purpose: optionsRef.current.purpose,
          },
          controller.signal,
        );

        if (controller.signal.aborted) {
          updateItem(id, { status: "aborted", error: null });
          return null;
        }

        updateItem(id, { status: "uploading", progress: 0 });

        const transfer = await uploadToPresignedUrl({
          url: presigned.uploadUrl,
          file,
          method: presigned.method ?? "PUT",
          contentType,
          headers: {
            ...(optionsRef.current.headers ?? {}),
            ...(presigned.headers ?? {}),
          },
          timeoutMs: optionsRef.current.timeoutMs,
          signal: controller.signal,
          xhrFactory: optionsRef.current.xhrFactory,
          onProgress: (p) => {
            if (!mountedRef.current || controller.signal.aborted) {
              return;
            }
            const nextItem: R2UploadItem<TConfirm> = {
              ...initialItem,
              contentType,
              status: "uploading",
              progress: p.percent,
            };
            updateItem(id, { progress: p.percent });
            optionsRef.current.onUploadProgress?.(nextItem);
          },
        });

        if (controller.signal.aborted) {
          updateItem(id, { status: "aborted", error: null });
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
        if (optionsRef.current.confirm) {
          updateItem(id, { status: "confirming", progress: 100 });
          confirmed = await optionsRef.current.confirm(
            uploaded,
            controller.signal,
          );
          if (controller.signal.aborted) {
            updateItem(id, { status: "aborted", error: null });
            return null;
          }
        }

        const finalResult: R2UploadResult<TConfirm> = {
          ...uploaded,
          ...(confirmed !== undefined ? { confirmed } : {}),
        };

        const doneItem: R2UploadItem<TConfirm> = {
          ...initialItem,
          contentType,
          status: "success",
          progress: 100,
          result: finalResult,
          error: null,
          validationError: null,
        };

        updateItem(id, doneItem);
        optionsRef.current.onUploadComplete?.(doneItem);
        return finalResult;
      } catch (caught) {
        if (isAbortError(caught, controller.signal)) {
          updateItem(id, { status: "aborted", error: null });
          return null;
        }
        const err =
          caught instanceof Error ? caught : new Error(String(caught));
        const failedItem: R2UploadItem<TConfirm> = {
          ...initialItem,
          status: "error",
          error: err,
        };
        updateItem(id, { status: "error", error: err });
        optionsRef.current.onUploadError?.(failedItem);
        return null;
      } finally {
        controllersRef.current.delete(id);
      }
    },
    [updateItem],
  );

  const uploadMany = useCallback(
    async (
      files: File[] | FileList,
    ): Promise<Array<R2UploadResult<TConfirm> | null>> => {
      const list = Array.from(files);
      if (list.length === 0) {
        return [];
      }
      const concurrency = Math.max(1, optionsRef.current.concurrency ?? 3);
      const results = new Array<R2UploadResult<TConfirm> | null>(list.length).fill(null);
      let cursor = 0;

      const worker = async () => {
        while (cursor < list.length) {
          const index = cursor;
          cursor += 1;
          const file = list[index];
          if (file) {
            results[index] = await upload(file);
          }
        }
      };

      const workerCount = Math.min(concurrency, list.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      return results;
    },
    [upload],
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
    } else if (latest) {
      if (latest.status === "success") {
        status = "success";
      } else if (latest.status === "error") {
        status = "error";
      } else if (latest.status === "aborted") {
        status = "aborted";
      }
    }

    const progress =
      items.length === 0
        ? 0
        : Math.round(
            items.reduce((sum, item) => sum + item.progress, 0) / items.length,
          );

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
