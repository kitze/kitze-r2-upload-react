import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
} from "react";

import {
  DEFAULT_IMAGE_MIME_TYPES,
  IMAGE_MEDIA_ACCEPT,
  type PresignRequest,
  type PresignResponse,
  type UploadValidationOptions,
  type ImageDimensions,
} from "../core";
import {
  useR2Upload,
  type R2UploadedFile,
  type R2UploadResult,
} from "./useR2Upload";

export interface R2ImageDropzoneLabels {
  prompt?: string;
  dragging?: string;
  uploadButton?: string;
  replaceButton?: string;
  removeButton?: string;
  cancelButton?: string;
  uploading?: string;
  inputAriaLabel?: string;
}

export interface R2ImageDropzoneClassNames {
  root?: string;
  previewWrapper?: string;
  previewImage?: string;
  actions?: string;
  button?: string;
  removeButton?: string;
  progressTrack?: string;
  progressBar?: string;
  error?: string;
}

export interface R2ImageDropzoneProps<TConfirm = unknown> {
  /** Current image URL (controlled). */
  value?: string | null;
  /** Called with the uploaded public URL (or `null` when removed). */
  onChange?: (url: string | null, result?: R2UploadResult<TConfirm> | null) => void;
  /** Backend presign function returning `{ uploadUrl, publicUrl, ... }`. */
  presign: (request: PresignRequest, signal: AbortSignal) => Promise<PresignResponse>;
  /** Optional confirmation step after direct PUT upload succeeds. */
  confirm?: (uploaded: R2UploadedFile, signal: AbortSignal) => Promise<TConfirm>;
  /** Optional resolver to extract a display URL from a completed upload (e.g. from `result.confirmed`). */
  resolveDisplayUrl?: (result: R2UploadResult<TConfirm>) => string | null | undefined;
  /** Optional purpose string forwarded to `presign`. */
  purpose?: string;
  /** Validation rules. Defaults to `DEFAULT_IMAGE_MIME_TYPES`. */
  validation?: UploadValidationOptions & {
    readDimensions?: (
      file: File,
      signal?: AbortSignal,
    ) => Promise<ImageDimensions>;
  };
  /** `<input accept>` attribute. Default: `"image/*,.heic,.heif"`. */
  accept?: string;
  /** Disable file picking, drop, and paste. */
  disabled?: boolean;
  /** Alt text for the preview image. Default: `"Uploaded image preview"`. */
  alt?: string;
  /** Allow pasting images from the clipboard while focused. Default: `true`. */
  allowPaste?: boolean;
  /** Custom XHR factory override (for tests). */
  xhrFactory?: () => XMLHttpRequest;
  /** Custom UI labels. */
  labels?: R2ImageDropzoneLabels;
  className?: string;
  classNames?: R2ImageDropzoneClassNames;
  /** Optional custom preview renderer. */
  renderPreview?: (info: {
    src: string;
    isUploading: boolean;
    progress: number;
  }) => ReactNode;
  onUploadComplete?: (result: R2UploadResult<TConfirm>) => void;
  onUploadError?: (error: Error) => void;
}

const DEFAULT_LABELS: Required<R2ImageDropzoneLabels> = {
  prompt: "Drop an image here, paste from clipboard, or choose a file",
  dragging: "Drop image to upload",
  uploadButton: "Upload image",
  replaceButton: "Replace",
  removeButton: "Remove",
  cancelButton: "Cancel",
  uploading: "Uploading...",
  inputAriaLabel: "Choose image file",
};

/**
 * Headless-friendly, zero-dependency R2/S3 image dropzone with drag-and-drop,
 * clipboard paste, file picker, live preview, upload progress bar, cancel,
 * replace, remove, and error feedback.
 */
export function R2ImageDropzone<TConfirm = unknown>({
  value = null,
  onChange,
  presign,
  confirm,
  resolveDisplayUrl,
  purpose,
  validation,
  accept = IMAGE_MEDIA_ACCEPT,
  disabled = false,
  alt = "Uploaded image preview",
  allowPaste = true,
  xhrFactory,
  labels,
  className,
  classNames,
  renderPreview,
  onUploadComplete,
  onUploadError,
}: R2ImageDropzoneProps<TConfirm>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const previewUrlRef = useRef<string | null>(null);
  const operationRef = useRef(0);
  const [isDragging, setIsDragging] = useState(false);
  const [localPreviewUrl, setLocalPreviewUrl] = useState<string | null>(null);
  const [displayUrlError, setDisplayUrlError] = useState<Error | null>(null);

  const mergedLabels: Required<R2ImageDropzoneLabels> = {
    ...DEFAULT_LABELS,
    ...labels,
  };

  const mergedValidation: UploadValidationOptions & {
    readDimensions?: (
      file: File,
      signal?: AbortSignal,
    ) => Promise<ImageDimensions>;
  } = {
    allowedTypes: DEFAULT_IMAGE_MIME_TYPES,
    ...validation,
  };

  const uploader = useR2Upload<TConfirm>({
    presign,
    confirm,
    purpose,
    validation: mergedValidation,
    xhrFactory,
    onUploadComplete: (item) => {
      if (item.result) {
        onUploadComplete?.(item.result);
      }
    },
    onUploadError: (item) => {
      if (item.error) {
        onUploadError?.(item.error);
      }
    },
  });

  const releasePreviewUrl = useCallback(() => {
    const current = previewUrlRef.current;
    previewUrlRef.current = null;
    if (
      current &&
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      URL.revokeObjectURL(current);
    }
  }, []);

  const clearLocalPreview = useCallback(() => {
    releasePreviewUrl();
    setLocalPreviewUrl(null);
  }, [releasePreviewUrl]);

  useEffect(() => {
    return () => {
      operationRef.current += 1;
      releasePreviewUrl();
    };
  }, [releasePreviewUrl]);

  const handleFile = useCallback(
    async (file: File | undefined) => {
      if (!file || disabled || uploader.isUploading) {
        return;
      }

      const operation = ++operationRef.current;
      setDisplayUrlError(null);

      if (
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function" &&
        file.type.startsWith("image/")
      ) {
        releasePreviewUrl();
        const preview = URL.createObjectURL(file);
        previewUrlRef.current = preview;
        setLocalPreviewUrl(preview);
      } else {
        clearLocalPreview();
      }

      uploader.reset();
      const result = await uploader.upload(file);

      if (operation !== operationRef.current) {
        return;
      }

      clearLocalPreview();

      if (result) {
        const displayUrl = resolveDisplayUrl?.(result) ?? result.publicUrl;
        if (displayUrl) {
          onChange?.(displayUrl, result);
        } else {
          const err = new Error(
            "Upload succeeded but no public display URL was returned.",
          );
          setDisplayUrlError(err);
          onUploadError?.(err);
        }
      }

      if (inputRef.current) {
        inputRef.current.value = "";
      }
    },
    [
      clearLocalPreview,
      disabled,
      onChange,
      onUploadError,
      releasePreviewUrl,
      resolveDisplayUrl,
      uploader,
    ],
  );

  const handleCancel = () => {
    operationRef.current += 1;
    uploader.abort();
    clearLocalPreview();
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (disabled) {
      return;
    }
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!disabled && event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (disabled) {
      return;
    }
    const file = event.dataTransfer?.files?.[0];
    void handleFile(file);
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!allowPaste || disabled) {
      return;
    }
    const clipboard = event.clipboardData;
    if (!clipboard) {
      return;
    }
    let pastedFile: File | undefined;
    if (clipboard.files && clipboard.files.length > 0) {
      pastedFile = clipboard.files[0];
    } else if (clipboard.items) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === "file") {
          pastedFile = item.getAsFile() ?? undefined;
          if (pastedFile) {
            break;
          }
        }
      }
    }
    if (pastedFile) {
      event.preventDefault();
      void handleFile(pastedFile);
    }
  };

  const handleRemove = () => {
    operationRef.current += 1;
    setDisplayUrlError(null);
    uploader.reset();
    clearLocalPreview();
    onChange?.(null, null);
  };

  const activeError = displayUrlError ?? uploader.error;
  const previewSrc = localPreviewUrl ?? value;
  const state = uploader.isUploading
    ? "uploading"
    : isDragging
      ? "dragging"
      : activeError
        ? "error"
        : previewSrc
          ? "filled"
          : "idle";

  return (
    <div
      role="region"
      tabIndex={disabled ? -1 : 0}
      aria-label={mergedLabels.inputAriaLabel}
      aria-disabled={disabled || undefined}
      data-state={state}
      className={className ?? classNames?.root}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onPaste={handlePaste}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        disabled={disabled || uploader.isUploading}
        aria-label={mergedLabels.inputAriaLabel}
        style={{ display: "none" }}
        onChange={(event) => {
          void handleFile(event.target.files?.[0]);
        }}
      />

      {previewSrc ? (
        <div className={classNames?.previewWrapper}>
          {renderPreview ? (
            renderPreview({
              src: previewSrc,
              isUploading: uploader.isUploading,
              progress: uploader.progress,
            })
          ) : (
            <img
              src={previewSrc}
              alt={alt}
              className={classNames?.previewImage}
            />
          )}
        </div>
      ) : (
        <p>{isDragging ? mergedLabels.dragging : mergedLabels.prompt}</p>
      )}

      {uploader.isUploading ? (
        <div
          role="progressbar"
          aria-label={mergedLabels.uploading}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={uploader.progress}
          className={classNames?.progressTrack}
        >
          <div
            className={classNames?.progressBar}
            style={{ width: `${uploader.progress}%` }}
          />
          <span>{uploader.progress}%</span>
        </div>
      ) : null}

      <div className={classNames?.actions}>
        {uploader.isUploading ? (
          <button
            type="button"
            className={classNames?.button}
            onClick={handleCancel}
          >
            {mergedLabels.cancelButton}
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            className={classNames?.button}
            onClick={() => inputRef.current?.click()}
          >
            {value ? mergedLabels.replaceButton : mergedLabels.uploadButton}
          </button>
        )}

        {value && !uploader.isUploading ? (
          <button
            type="button"
            disabled={disabled}
            className={classNames?.removeButton}
            onClick={handleRemove}
          >
            {mergedLabels.removeButton}
          </button>
        ) : null}
      </div>

      {activeError ? (
        <p role="alert" className={classNames?.error}>
          {activeError.message}
        </p>
      ) : null}
    </div>
  );
}
