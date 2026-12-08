import {
    createCipheriv,
    createDecipheriv,
    randomBytes,
} from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

export type EncryptedSecretPayload = {
    encrypted: string;
    iv: string;
    tag: string;
    keyId: string;
};

function parseKeyMaterial(rawKey: string | undefined, envName: string): Buffer {
    const trimmed = rawKey?.trim();
    if (!trimmed) {
        throw new Error("SMTP_ENCRYPTION_NOT_CONFIGURED");
    }

    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
        return Buffer.from(trimmed, "hex");
    }

    const fromBase64 = Buffer.from(trimmed, "base64");
    if (fromBase64.length === 32) {
        return fromBase64;
    }

    throw new Error(
        `${envName} must be a 32-byte secret encoded as 64 hex chars or base64`,
    );
}

function resolveCurrentKey(): { keyId: string; key: Buffer } {
    const keyId = process.env.SMTP_ENCRYPTION_KEY_ID?.trim() || "v1";
    const key = parseKeyMaterial(
        process.env.SMTP_ENCRYPTION_KEY,
        "SMTP_ENCRYPTION_KEY",
    );
    return { keyId, key };
}

function resolveDecryptionKey(keyId?: string | null): Buffer {
    const currentKeyId = process.env.SMTP_ENCRYPTION_KEY_ID?.trim() || "v1";
    const prevKeyId = process.env.SMTP_ENCRYPTION_KEY_PREVIOUS_ID?.trim();
    const prevKeyRaw = process.env.SMTP_ENCRYPTION_KEY_PREVIOUS?.trim();

    if (
        keyId &&
        prevKeyId &&
        keyId === prevKeyId &&
        prevKeyRaw
    ) {
        return parseKeyMaterial(prevKeyRaw, "SMTP_ENCRYPTION_KEY_PREVIOUS");
    }

    if (keyId && keyId !== currentKeyId) {
        if (prevKeyRaw && !prevKeyId) {
            return parseKeyMaterial(prevKeyRaw, "SMTP_ENCRYPTION_KEY_PREVIOUS");
        }
        throw new Error(`Unknown encryption keyId: ${keyId}`);
    }

    return parseKeyMaterial(
        process.env.SMTP_ENCRYPTION_KEY,
        "SMTP_ENCRYPTION_KEY",
    );
}

export function isSecretEncryptionConfigured(): boolean {
    try {
        resolveCurrentKey();
        return true;
    } catch {
        return false;
    }
}

export function encryptSecret(
    plaintext: string,
    aad: string,
): EncryptedSecretPayload {
    if (!plaintext) {
        throw new Error("EMPTY_SECRET_PLAINTEXT");
    }
    const { keyId, key } = resolveCurrentKey();
    const iv = randomBytes(IV_LENGTH_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
    ]);
    const tag = cipher.getAuthTag();

    return {
        encrypted: ciphertext.toString("base64"),
        iv: iv.toString("base64"),
        tag: tag.toString("base64"),
        keyId,
    };
}

export function decryptSecret(
    payload: {
        encrypted: string;
        iv: string;
        tag: string;
        keyId?: string | null;
    },
    aad: string,
): string {
    const key = resolveDecryptionKey(payload.keyId);
    const iv = Buffer.from(payload.iv, "base64");
    const tag = Buffer.from(payload.tag, "base64");
    const encrypted = Buffer.from(payload.encrypted, "base64");

    if (iv.length !== IV_LENGTH_BYTES || tag.length !== AUTH_TAG_LENGTH_BYTES) {
        throw new Error("INVALID_SECRET_ENVELOPE");
    }

    const decipher = createDecipheriv(ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([
        decipher.update(encrypted),
        decipher.final(),
    ]);
    return decrypted.toString("utf8");
}
