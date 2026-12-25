"use client";
import { visibleName } from "@/lib/file-name";
import { api } from "./ui";
export type UploadReservation = {
  id: string;
  upload_url_template: string;
  complete_url: string;
  chunk_size: number;
  chunk_count: number;
  headers: Record<string, string>;
};
/** Uploads in chunks. Without a recipient the file is reserved for a memo. */
export async function uploadFile(
  file: File,
  recipient: string | null,
  progress: (text: string) => void,
  cached?: UploadReservation,
  reserved?: (value: UploadReservation) => void,
  signal?: AbortSignal,
) {
  const upload =
    cached ||
    (
      await api<{ data: UploadReservation }>("/api/v1/files/uploads", {
        method: "POST",
        signal,
        body: JSON.stringify({
          ...(recipient ? { recipient } : {}),
          name: visibleName(file.name),
          content_type: file.type || "application/octet-stream",
          size: file.size,
        }),
      })
    ).data;
  if (!cached) reserved?.(upload);
  for (let index = 0; index < upload.chunk_count; index++) {
    progress(`Uploading ${file.name} · ${Math.round((index / upload.chunk_count) * 100)}%`);
    await api(upload.upload_url_template.replace("{index}", String(index)), {
      method: "PUT",
      signal,
      headers: upload.headers,
      body: file.slice(
        index * upload.chunk_size,
        Math.min((index + 1) * upload.chunk_size, file.size),
      ),
    });
  }
  progress(`Finalizing ${file.name}…`);
  await api(upload.complete_url, { method: "POST", signal });
  return upload.id;
}
