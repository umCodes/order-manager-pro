/** The longest side a receipt photo is kept at: plenty to read it, far smaller to upload. */
const MAX_SIDE_PX = 1600;
const JPEG_QUALITY = 0.8;

/**
 * Shrinks a receipt photo from the phone's camera (often 3–10 MB) to a JPEG
 * of at most 1600 px a side, so it uploads quickly and fits Zoho's limit.
 * A PDF, or a photo the browser can't draw, is sent as it is.
 */
export async function prepareReceipt(file: File): Promise<Blob> {
  if (!file.type.startsWith("image/")) return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, MAX_SIDE_PX / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    if (!context) return file;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}
