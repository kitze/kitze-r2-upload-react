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
});
