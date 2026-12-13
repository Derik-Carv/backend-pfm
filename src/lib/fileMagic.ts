import type { TenantArchiveExtension } from "@/lib/archivePath";

export const DEFAULT_MAX_PDF_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export type ValidatedAttachment = {
    mimeType: "application/pdf" | "image/jpeg" | "image/png" | "image/webp";
    extension: TenantArchiveExtension;
    sizeBytes: number;
};

const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function detectByMagicBytes(
    buffer: Buffer,
): Pick<ValidatedAttachment, "mimeType" | "extension"> | null {
    if (buffer.length >= 5 && buffer.subarray(0, 5).equals(PDF_MAGIC)) {
        return { mimeType: "application/pdf", extension: "pdf" };
    }
    if (
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
    ) {
        return { mimeType: "image/jpeg", extension: "jpg" };
    }
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
        return { mimeType: "image/png", extension: "png" };
    }
    if (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
        buffer.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
        return { mimeType: "image/webp", extension: "webp" };
    }
    return null;
}

/**
 * Validates file signature strictly by magic bytes (never trusting MIME or filename alone).
 */
export function validateAttachmentBuffer(
    buffer: Buffer,
    options: {
        allowImages: boolean;
        maxPdfBytes?: number;
        maxImageBytes?: number;
    },
): ValidatedAttachment {
    if (buffer.length === 0) {
        throw new Error("EMPTY_FILE");
    }

    const detected = detectByMagicBytes(buffer);
    if (!detected) {
        throw new Error("INVALID_FILE_TYPE");
    }

    if (detected.extension !== "pdf" && !options.allowImages) {
        throw new Error("INVALID_FILE_TYPE");
    }

    const maxBytes =
        detected.extension === "pdf"
            ? (options.maxPdfBytes ?? DEFAULT_MAX_PDF_BYTES)
            : (options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES);

    if (buffer.length > maxBytes) {
        throw new Error("FILE_TOO_LARGE");
    }

    return {
        ...detected,
        sizeBytes: buffer.length,
    };
}

/**
 * Masks an e-mail address for LGPD-safe audit storage while preserving domain context.
 * Example: `christian.soni@st1.net.br` -> `ch***@st1.net.br`
 */
export function maskEmailForAudit(email: string): string {
    const trimmed = email.trim().toLowerCase();
    const atIndex = trimmed.indexOf("@");
    if (atIndex <= 0) {
        return "***";
    }
    const local = trimmed.slice(0, atIndex);
    const domain = trimmed.slice(atIndex + 1);
    const visible = local.slice(0, Math.min(2, local.length));
    return `${visible}***@${domain}`;
}
