import { MAX_INLINE_IMAGE_BYTES } from "../acp/client.js";
import { saveInboundMedia } from "../channels/utils.js";
import type { InboundAttachment } from "../types.js";

/** Maximum attachment payload size downloaded and cached to disk (20 MiB). */
export const MAX_INLINE_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Default bounded concurrency for lazy inbound attachment downloads per message. */
export const DEFAULT_ATTACHMENT_MATERIALIZE_CONCURRENCY = 3;

export interface MaterializeAttachmentsOptions {
  mediaDir: string;
  channel: string;
  msgId: string;
  concurrency?: number;
}

function isImageAttachment(att: InboundAttachment): boolean {
  return (
    att.type === "image" ||
    (att.mimeType?.toLowerCase().startsWith("image/") ?? false)
  );
}

async function materializeSingleAttachment(
  att: InboundAttachment,
  mediaDir: string,
  channel: string,
  msgId: string,
): Promise<void> {
  const readFn = att.read;
  if (att.localPath || typeof readFn !== "function") {
    return;
  }

  // Clear lazy reader once handled so downstream consumers never re-download
  // an oversized or failed attachment.
  delete att.read;

  if (
    typeof att.sizeBytes === "number" &&
    att.sizeBytes > MAX_INLINE_ATTACHMENT_BYTES
  ) {
    delete att.data;
    return;
  }

  try {
    const raw: Buffer | Uint8Array = await readFn();
    if (!raw || raw.byteLength > MAX_INLINE_ATTACHMENT_BYTES) {
      delete att.data;
      return;
    }

    const buf = Buffer.isBuffer(raw)
      ? raw
      : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);

    if (att.sizeBytes === undefined) {
      att.sizeBytes = buf.byteLength;
    }

    att.localPath = await saveInboundMedia(
      mediaDir,
      channel,
      att.guid ?? msgId ?? "msg",
      att.name,
      buf,
    );

    if (isImageAttachment(att) && buf.byteLength <= MAX_INLINE_IMAGE_BYTES) {
      att.data = buf;
    } else {
      delete att.data;
    }
  } catch {
    // Keep metadata-only attachment if download or disk persistence fails.
    delete att.data;
  }
}

/**
 * Materializes lazy inbound attachments (those lacking `localPath` and exposing
 * `att.read`) with bounded concurrency, enforcing size caps, saving to disk,
 * and dropping `att.data` for non-images and images exceeding `MAX_INLINE_IMAGE_BYTES`.
 */
export async function materializeInboundAttachments(
  attachments: InboundAttachment[] | undefined,
  options: MaterializeAttachmentsOptions,
): Promise<void> {
  if (!attachments || attachments.length === 0) {
    return;
  }

  const targets = attachments.filter(
    (att) => !att.localPath && typeof att.read === "function",
  );
  if (targets.length === 0) {
    return;
  }

  const rawConcurrency =
    options.concurrency ?? DEFAULT_ATTACHMENT_MATERIALIZE_CONCURRENCY;
  const concurrency = Math.max(1, Math.floor(rawConcurrency));
  const workerCount = Math.min(concurrency, targets.length);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < targets.length) {
        const index = nextIndex;
        nextIndex += 1;
        const att = targets[index];
        if (!att) {
          break;
        }
        await materializeSingleAttachment(
          att,
          options.mediaDir,
          options.channel,
          options.msgId,
        );
      }
    }),
  );
}
