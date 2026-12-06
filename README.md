# @kitze/r2-upload-react

Zero-dependency React 19 direct-to-Cloudflare-R2 and S3 presigned upload hook, client-side file validation, real `XMLHttpRequest` progress and `AbortSignal` cancellation, and a headless-friendly `<R2ImageDropzone />`.

Pairs 1:1 with [`laravel-go-r2-uploads`](https://github.com/kitze/laravel-go-r2-uploads), [`laravel-rust-r2-uploads`](https://github.com/kitze/laravel-rust-r2-uploads), and Laravel PHP Flysystem presigned upload controllers, as well as Next.js, TanStack Start, Remix, and Hono backends.

## Features

- **Zero runtime dependencies:** Uses native `XMLHttpRequest`, `AbortController`, and `fetch`. Zero lock-in to Next.js, tRPC, Inertia, TanStack, or any UI component library.
- **Typed client-side validation (`validateUploadFile`):** MIME allowlists (including wildcards like `image/*`), extension fallback for HEIC/HEIF/AVIF, nonempty and max-byte checks, active content-type XSS guards (`image/svg+xml`, `text/html`), and async `getImageDimensions` / `validateUploadFileWithDimensions`.
- **Real progress + abort (`uploadToPresignedUrl`):** Streams genuine upload percentages (`0..100`) through `XMLHttpRequest`, supports custom headers, timeouts, `ETag` extraction, and instant `AbortSignal` cancellation.
- **Stateful React hook (`useR2Upload`):** Single (`upload`) and bounded-concurrency batch (`uploadMany`) uploads with per-file `status`, `progress`, `result`, `error`, `abort(id?)`, `reset()`, and an optional `confirm(uploaded)` callback for server-side HEAD verification or ledger commits.
- **Headless `<R2ImageDropzone />`:** Drag-and-drop, clipboard paste, file picker, live preview, accessible progress bar, cancel/replace/remove controls, and inline error display.
- **Clean subpath exports:** Import pure helpers from `@kitze/r2-upload-react/core`, React hooks/components from `@kitze/r2-upload-react/react`, or everything from `@kitze/r2-upload-react`.

## Install

```bash
pnpm add @kitze/r2-upload-react
```

Peer dependencies: `react >= 19`, `react-dom >= 19`.

## Quick Start

### 1. Upload files with `useR2Upload`

```tsx
import {
  createHttpPresignClient,
  DEFAULT_IMAGE_MIME_TYPES,
  useR2Upload,
} from "@kitze/r2-upload-react";

const presign = createHttpPresignClient("/api/uploads/presign");

export function AvatarUploader() {
  const { upload, abort, reset, isUploading, progress, result, error } =
    useR2Upload({
      presign,
      purpose: "profile-avatar",
      validation: {
        allowedTypes: DEFAULT_IMAGE_MIME_TYPES,
        maxBytes: 10 * 1024 * 1024,
      },
      // Optional: confirm with your backend after R2 PUT succeeds
      confirm: async (uploaded, signal) => {
        const res = await fetch("/api/uploads/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: uploaded.key,
            publicId: uploaded.publicId,
            etag: uploaded.etag,
          }),
          signal,
        });
        if (!res.ok) throw new Error("Upload confirmation failed");
        return res.json();
      },
    });

  return (
    <div>
      <input
        type="file"
        accept="image/*"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void upload(file);
        }}
      />
      {isUploading && (
        <div>
          <span>{progress}%</span>
          <button type="button" onClick={() => abort()}>
            Cancel
          </button>
        </div>
      )}
      {result?.publicUrl && <img src={result.publicUrl} alt="Uploaded avatar" />}
      {error && <p role="alert">{error.message}</p>}
      <button type="button" onClick={reset}>
        Reset
      </button>
    </div>
  );
}
```

### 2. Drop-in `<R2ImageDropzone />`

```tsx
import { useState } from "react";
import {
  createHttpPresignClient,
  R2ImageDropzone,
  STATIC_IMAGE_MIME_TYPES,
} from "@kitze/r2-upload-react";

const presign = createHttpPresignClient("/api/uploads/presign");

export function CoverField() {
  const [url, setUrl] = useState<string | null>(null);

  return (
    <R2ImageDropzone
      value={url}
      onChange={setUrl}
      presign={presign}
      purpose="profile-cover"
      validation={{
        allowedTypes: STATIC_IMAGE_MIME_TYPES,
        maxBytes: 15 * 1024 * 1024,
        minWidth: 600,
      }}
    />
  );
}
```

### 3. Pairing with Laravel Go / Rust / PHP backends

`createHttpPresignClient` sends `POST { fileName, contentType, size, purpose }` and accepts both camelCase (`uploadUrl`, `publicUrl`, `publicId`, `key`) and snake_case (`upload_url`, `public_url`, `public_id`, `object_key`) JSON responses.

#### Laravel for Go (`laravel-go-r2-uploads`)

```go
r2 := r2uploads.From(r)
key, _ := r2uploads.GenerateObjectKey(req.Purpose, req.ContentType, time.Now())
signed, _ := r2.PresignPut(key, req.ContentType, req.Size, 5*time.Minute)
return web.JSON(map[string]any{
    "uploadUrl": signed.URL,
    "publicUrl": r2.PublicURL(key),
    "key":       key,
})
```

#### Laravel for Rust (`laravel-rust-r2-uploads`)

Return `upload_url`, `public_id`, and `object_key` from your presign handler, then pass a `confirm` callback to `useR2Upload` that hits your confirm endpoint so `laravel-rust-r2-uploads` performs its HEAD verification and transitions the upload ledger from `pending` to `confirmed`.

#### Laravel PHP (Flysystem / S3 driver)

```php
['url' => $uploadUrl, 'headers' => $headers] = Storage::disk('r2')
    ->temporaryUploadUrl($key, now()->addMinutes(5));

return response()->json([
    'uploadUrl' => $uploadUrl,
    'publicUrl' => Storage::disk('r2')->url($key),
    'key' => $key,
    'headers' => $headers,
]);
```

## API Reference

### `@kitze/r2-upload-react/core`

- `validateUploadFile(file, options?)`: Synchronous validation returning `{ valid: true, contentType }` or `{ valid: false, error }` with typed codes: `EMPTY_FILE`, `FILE_TOO_LARGE`, `UNSUPPORTED_TYPE`, `ACTIVE_CONTENT_TYPE`.
- `getImageDimensions(file)` / `validateUploadFileWithDimensions(file, options?)`: Async image pixel dimension checks (`minWidth`, `minHeight`, `maxWidth`, `maxHeight`, `DIMENSIONS_TOO_SMALL`, `DIMENSIONS_TOO_LARGE`, `INVALID_IMAGE`).
- `uploadToPresignedUrl(options)`: Direct `XMLHttpRequest` upload with `onProgress({ loaded, total, percent })`, `headers`, `timeoutMs`, and `signal` (`AbortSignal`).
- `createHttpPresignClient(endpoint, options?)`: Ready-made presign fetcher supporting camelCase and snake_case backend responses.
- `resolveUploadContentType`, `isActiveContentType`, `formatBytes`, `DEFAULT_IMAGE_MIME_TYPES`, `STATIC_IMAGE_MIME_TYPES`, `DEFAULT_VIDEO_MIME_TYPES`.

### `@kitze/r2-upload-react` & `@kitze/r2-upload-react/react`

- `useR2Upload(options)`: Returns `{ items, latest, status, progress, isUploading, result, error, upload, uploadMany, abort, remove, reset }`.
- `<R2ImageDropzone>`: Accessible drag-and-drop, paste, and file picker image uploader with preview, progress bar, cancel, replace, remove, and error alert.

## Verification

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
npm pack --dry-run
```

## License

MIT. See [LICENSE](LICENSE).
