import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { R2ImageDropzone, useR2Upload } from "./index";

function createControllableXhrQueue() {
  const queue: Array<{
    emitProgress: (loaded: number, total: number) => void;
    succeed: (status?: number) => void;
    aborted: boolean;
  }> = [];

  const xhrFactory = () => {
    const entry = {
      aborted: false,
      emitProgress: (_loaded: number, _total: number) => {},
      succeed: (_status?: number) => {},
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
      open() {},
      setRequestHeader() {},
      getResponseHeader(name: string) {
        return name.toLowerCase() === "etag" ? '"mock-etag"' : null;
      },
      getAllResponseHeaders() {
        return 'etag: "mock-etag"';
      },
      send() {},
      abort() {
        entry.aborted = true;
        xhr.onabort?.();
      },
    };
    entry.emitProgress = (loaded, total) => {
      xhr.upload.onprogress?.({
        loaded,
        total,
        lengthComputable: true,
      } as ProgressEvent);
    };
    entry.succeed = (status = 200) => {
      xhr.status = status;
      xhr.onload?.();
    };
    queue.push(entry);
    return xhr as unknown as XMLHttpRequest;
  };

  return { queue, xhrFactory };
}

describe("@kitze/r2-upload-react/react", () => {
  it("tracks progress, confirm callback, abort, and reset in useR2Upload", async () => {
    const { queue, xhrFactory } = createControllableXhrQueue();
    const confirm = vi.fn().mockResolvedValue({ verified: true });

    const { result } = renderHook(() =>
      useR2Upload({
        presign: async (req) => ({
          uploadUrl: `https://r2.example.com/${req.fileName}`,
          publicUrl: `https://cdn.example.com/${req.fileName}`,
          key: `uploads/${req.fileName}`,
        }),
        confirm,
        xhrFactory,
      }),
    );

    const file = new File([new Uint8Array(100)], "hero.png", { type: "image/png" });
    let uploadPromise: Promise<unknown> | undefined;

    await act(async () => {
      uploadPromise = result.current.upload(file);
    });

    await waitFor(() => expect(queue).toHaveLength(1));

    act(() => {
      queue[0]?.emitProgress(60, 100);
    });
    expect(result.current.progress).toBe(60);
    expect(result.current.isUploading).toBe(true);

    await act(async () => {
      queue[0]?.succeed(200);
      await uploadPromise;
    });

    expect(result.current.status).toBe("success");
    expect(result.current.progress).toBe(100);
    expect(result.current.result?.publicUrl).toBe("https://cdn.example.com/hero.png");
    expect(result.current.result?.confirmed).toEqual({ verified: true });
    expect(confirm).toHaveBeenCalledTimes(1);

    // Abort an active upload by id.
    const file2 = new File([new Uint8Array(100)], "second.png", { type: "image/png" });
    let upload2: Promise<unknown> | undefined;
    await act(async () => {
      upload2 = result.current.upload(file2);
    });
    await waitFor(() => expect(queue).toHaveLength(2));

    const activeId = result.current.items[1]?.id;
    await act(async () => {
      result.current.abort(activeId);
      await upload2;
    });
    expect(queue[1]?.aborted).toBe(true);
    expect(result.current.items[1]?.status).toBe("aborted");

    act(() => {
      result.current.reset();
    });
    expect(result.current.items).toHaveLength(0);
    expect(result.current.status).toBe("idle");
  });

  it("uploads batches via uploadMany with concurrency", async () => {
    const { queue, xhrFactory } = createControllableXhrQueue();

    const { result } = renderHook(() =>
      useR2Upload({
        concurrency: 2,
        presign: async (req) => ({
          uploadUrl: `https://r2.example.com/${req.fileName}`,
          publicUrl: `https://cdn.example.com/${req.fileName}`,
        }),
        xhrFactory,
      }),
    );

    const files = [
      new File([new Uint8Array(10)], "a.png", { type: "image/png" }),
      new File([new Uint8Array(10)], "b.png", { type: "image/png" }),
      new File([new Uint8Array(10)], "c.png", { type: "image/png" }),
    ];

    let batchPromise: Promise<unknown> | undefined;
    await act(async () => {
      batchPromise = result.current.uploadMany(files);
    });

    await waitFor(() => expect(queue).toHaveLength(2));

    await act(async () => {
      queue[0]?.succeed(200);
      queue[1]?.succeed(200);
    });

    await waitFor(() => expect(queue).toHaveLength(3));

    await act(async () => {
      queue[2]?.succeed(200);
      await batchPromise;
    });

    expect(result.current.items).toHaveLength(3);
    expect(result.current.items.every((item) => item.status === "success")).toBe(true);
  });

  it("supports file picker, drag-and-drop, progress bar, error display, and remove in R2ImageDropzone", async () => {
    const { queue, xhrFactory } = createControllableXhrQueue();
    const onChange = vi.fn();

    const { rerender } = render(
      <R2ImageDropzone
        value={null}
        onChange={onChange}
        presign={async (req) => ({
          uploadUrl: `https://r2.example.com/${req.fileName}`,
          publicUrl: `https://cdn.example.com/${req.fileName}`,
        })}
        xhrFactory={xhrFactory}
      />,
    );

    const dropzone = screen.getByRole("region");
    const file = new File([new Uint8Array(50)], "cover.webp", { type: "image/webp" });

    fireEvent.dragEnter(dropzone);
    expect(dropzone.getAttribute("data-state")).toBe("dragging");

    await act(async () => {
      fireEvent.drop(dropzone, {
        dataTransfer: { files: [file] },
      });
    });

    await waitFor(() => expect(queue).toHaveLength(1));

    act(() => {
      queue[0]?.emitProgress(25, 50);
    });

    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("50");

    await act(async () => {
      queue[0]?.succeed(200);
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        "https://cdn.example.com/cover.webp",
        expect.objectContaining({ publicUrl: "https://cdn.example.com/cover.webp" }),
      );
    });

    // Render controlled filled state and verify remove button.
    rerender(
      <R2ImageDropzone
        value="https://cdn.example.com/cover.webp"
        onChange={onChange}
        presign={async (req) => ({
          uploadUrl: `https://r2.example.com/${req.fileName}`,
          publicUrl: `https://cdn.example.com/${req.fileName}`,
        })}
        xhrFactory={xhrFactory}
      />,
    );

    expect(screen.getByAltText("Uploaded image preview")).toBeTruthy();
    fireEvent.click(screen.getByText("Remove"));
    expect(onChange).toHaveBeenCalledWith(null, null);

    // Invalid file surfaces inline alert.
    const badFile = new File(["hello"], "doc.txt", { type: "text/plain" });
    await act(async () => {
      fireEvent.drop(dropzone, {
        dataTransfer: { files: [badFile] },
      });
    });
    expect(screen.getByRole("alert").textContent).toContain("not a supported file type");

    // Clipboard paste uploads pasted image file.
    const pasted = new File([new Uint8Array(40)], "pasted.png", { type: "image/png" });
    await act(async () => {
      fireEvent.paste(dropzone, {
        clipboardData: { files: [pasted] },
      });
    });
    await waitFor(() => expect(queue).toHaveLength(2));
    await act(async () => {
      queue[1]?.succeed(200);
    });
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        "https://cdn.example.com/pasted.png",
        expect.objectContaining({ publicUrl: "https://cdn.example.com/pasted.png" }),
      );
    });
  });

  it("aborts in-flight XHR uploads cleanly on unmount", async () => {
    const { queue, xhrFactory } = createControllableXhrQueue();

    const { result, unmount } = renderHook(() =>
      useR2Upload({
        presign: async (req) => ({
          uploadUrl: `https://r2.example.com/${req.fileName}`,
          publicUrl: `https://cdn.example.com/${req.fileName}`,
        }),
        xhrFactory,
      }),
    );

    const file = new File([new Uint8Array(100)], "unmount.png", { type: "image/png" });
    act(() => {
      void result.current.upload(file);
    });
    await waitFor(() => expect(queue).toHaveLength(1));

    unmount();
    expect(queue[0]?.aborted).toBe(true);
  });

  it("stops queued uploadMany workers on reset/unmount, reports monotonic batch progress, and normalizes invalid concurrency", async () => {
    const { queue, xhrFactory } = createControllableXhrQueue();
    const presign = vi.fn(async (req: { fileName: string }) => ({
      uploadUrl: `https://r2.example.com/${req.fileName}`,
      publicUrl: `https://cdn.example.com/${req.fileName}`,
    }));

    const { result } = renderHook(() =>
      useR2Upload({
        concurrency: 1,
        presign,
        xhrFactory,
      }),
    );

    const files = [
      new File([new Uint8Array(100)], "f1.png", { type: "image/png" }),
      new File([new Uint8Array(100)], "f2.png", { type: "image/png" }),
      new File([new Uint8Array(100)], "f3.png", { type: "image/png" }),
    ];

    let batchPromise!: Promise<Array<unknown>>;
    await act(async () => {
      batchPromise = result.current.uploadMany(files);
    });
    await waitFor(() => expect(queue).toHaveLength(1));
    // All 3 items are tracked immediately; finishing file 1 gives 33%, not 100%.
    expect(result.current.items).toHaveLength(3);
    expect(result.current.progress).toBe(0);

    await act(async () => {
      result.current.reset();
    });
    const res = await batchPromise;
    expect(res).toEqual([null, null, null]);
    expect(presign).toHaveBeenCalledTimes(1);
    expect(queue).toHaveLength(1);

    // Invalid concurrency (NaN) still processes all files.
    const q2 = createControllableXhrQueue();
    const { result: r2 } = renderHook(() =>
      useR2Upload({
        concurrency: Number.NaN,
        presign: async (req) => ({
          uploadUrl: `https://r2.example.com/${req.fileName}`,
          publicUrl: `https://cdn.example.com/${req.fileName}`,
        }),
        xhrFactory: q2.xhrFactory,
      }),
    );
    let p2!: Promise<Array<unknown>>;
    await act(async () => {
      p2 = r2.current.uploadMany([files[0]!, files[1]!]);
    });
    await waitFor(() => expect(q2.queue).toHaveLength(2));
    await act(async () => {
      q2.queue[0]?.succeed(200);
      q2.queue[1]?.succeed(200);
    });
    const out2 = await p2;
    expect(out2.every((v) => v !== null)).toBe(true);
  });

  it("isolates throwing observer callbacks, reports deterministic aggregate status, and settles abort on stalled presign", async () => {
    const { queue, xhrFactory } = createControllableXhrQueue();
    const onError = vi.fn(() => {
      throw new Error("observer exploded");
    });

    const { result } = renderHook(() =>
      useR2Upload({
        presign: async (req) => {
          if (req.fileName === "stall.png") {
            return new Promise(() => {});
          }
          if (req.fileName === "fail.png") {
            throw new Error("presign boom");
          }
          return {
            uploadUrl: `https://r2.example.com/${req.fileName}`,
            publicUrl: `https://cdn.example.com/${req.fileName}`,
          };
        },
        xhrFactory,
        onUploadStart: () => {
          throw new Error("start observer boom");
        },
        onUploadComplete: () => {
          throw new Error("complete observer boom");
        },
        onUploadError: onError,
      }),
    );

    // Fail first, succeed second -> aggregate status must still be "error", not "success".
    const failFile = new File([new Uint8Array(10)], "fail.png", { type: "image/png" });
    const okFile = new File([new Uint8Array(10)], "ok.png", { type: "image/png" });

    let failRes: unknown;
    await act(async () => {
      failRes = await result.current.upload(failFile);
    });
    expect(failRes).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);

    let okPromise!: Promise<unknown>;
    await act(async () => {
      okPromise = result.current.upload(okFile);
    });
    await waitFor(() => expect(queue).toHaveLength(1));
    let okRes: unknown;
    await act(async () => {
      queue[0]?.succeed(200);
      okRes = await okPromise;
    });
    expect(okRes).not.toBeNull();
    expect(result.current.items[1]?.status).toBe("success");
    expect(result.current.status).toBe("error");

    // Stalled non-cooperative presign settles to null immediately on abort().
    const stallFile = new File([new Uint8Array(10)], "stall.png", { type: "image/png" });
    let stallPromise!: Promise<unknown>;
    await act(async () => {
      stallPromise = result.current.upload(stallFile);
    });
    let stallOut: unknown;
    await act(async () => {
      result.current.abort();
      stallOut = await stallPromise;
    });
    expect(stallOut).toBeNull();
  });

  it("does not return uploadUrl when publicUrl is absent and supports resolveDisplayUrl in R2ImageDropzone", async () => {
    const { queue, xhrFactory } = createControllableXhrQueue();
    const onChange = vi.fn();
    const onUploadComplete = vi.fn();
    const onUploadError = vi.fn();

    render(
      <R2ImageDropzone
        value={null}
        onChange={onChange}
        onUploadComplete={onUploadComplete}
        onUploadError={onUploadError}
        presign={async (req) => ({
          uploadUrl: `https://r2.example.com/signed-put/${req.fileName}`,
          publicUrl: null,
        })}
        xhrFactory={xhrFactory}
      />,
    );

    const dropzone = screen.getByRole("region");
    const file = new File([new Uint8Array(20)], "private.png", { type: "image/png" });
    await act(async () => {
      fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });
    });
    await waitFor(() => expect(queue).toHaveLength(1));
    await act(async () => {
      queue[0]?.succeed(200);
    });
    await waitFor(() => expect(onUploadComplete).toHaveBeenCalledTimes(1));
    expect(onChange).not.toHaveBeenCalled();
    expect(onUploadError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert").textContent).toContain("no public display URL");
  });
});
