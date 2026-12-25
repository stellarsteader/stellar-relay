import type { FileInfo } from "./ui";
import { visibleName } from "@/lib/file-name";

/** Raster images only: SVG can carry scripts, so it stays a plain download. */
export const isImage = (f: FileInfo) =>
  /^image\/(png|jpe?g|gif|webp|avif|heic|heif|bmp)$/i.test(f.content_type);

const contentPath = (file: FileInfo, shareToken?: string) =>
  shareToken ? `/api/v1/shared/files/${file.id}/content` : `/api/v1/files/${file.id}/content`;
const auth = (shareToken?: string): HeadersInit =>
  shareToken ? { Authorization: `Share ${shareToken}` } : {};

/**
 * File contents are fetched with the caller's credentials and kept as blob
 * URLs for the page's lifetime, so a preview, the viewer and a download share
 * one transfer per file. Previews ask the server not to log them (it honours
 * that for the owner only).
 */
const blobs = new Map<string, Promise<string>>();
const keyOf = (file: FileInfo, shareToken?: string) => `${shareToken ? "s" : "a"}:${file.id}`;
export function fileUrl(file: FileInfo, shareToken?: string, preview = true) {
  const key = keyOf(file, shareToken);
  let url = blobs.get(key);
  if (!url) {
    url = fetch(`${contentPath(file, shareToken)}${preview && !shareToken ? "?preview=1" : ""}`, {
      cache: "no-store",
      headers: auth(shareToken),
    }).then(async (r) => {
      if (!r.ok) throw new Error("The file could not be downloaded. Check your access and retry.");
      // Files are served as octet-stream. Raster images get their declared
      // type so every browser draws them; nothing else is retyped.
      const blob = await r.blob();
      return URL.createObjectURL(
        isImage(file) ? new Blob([blob], { type: file.content_type }) : blob,
      );
    });
    url.catch(() => blobs.delete(key));
    blobs.set(key, url);
  }
  return url;
}

/** Saves the file. A copy already loaded for a preview is reused, after a HEAD request that records the download. */
export async function downloadFile(file: FileInfo, shareToken?: string) {
  if (blobs.has(keyOf(file, shareToken))) {
    const head = await fetch(contentPath(file, shareToken), {
      method: "HEAD",
      cache: "no-store",
      headers: auth(shareToken),
    });
    if (!head.ok) throw new Error("The file could not be downloaded. Check your access and retry.");
  }
  const link = document.createElement("a");
  link.href = await fileUrl(file, shareToken, false);
  link.download = visibleName(file.name);
  document.body.appendChild(link);
  link.click();
  link.remove();
}
