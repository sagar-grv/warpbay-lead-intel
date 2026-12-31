import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { LLMConfig } from "../src/lib/types";

function encryptionKey(): Buffer {
  const raw = process.env.JOB_CREDENTIAL_KEY?.trim();
  const key = raw ? Buffer.from(raw, "base64") : Buffer.alloc(0);
  if (key.length !== 32) throw new Error("JOB_CREDENTIAL_KEY must be a base64-encoded 32-byte key for BYOK jobs");
  return key;
}

export function encryptLlmConfig(config: Partial<LLMConfig>): string | null {
  const safe = {
    geminiApiKey: config.geminiApiKey?.trim() || "", groqApiKey: config.groqApiKey?.trim() || "",
    nvidiaApiKey: config.nvidiaApiKey?.trim() || "", openrouterApiKey: config.openrouterApiKey?.trim() || "",
    geminiModel: config.geminiModel?.trim() || "", groqModel: config.groqModel?.trim() || "",
    nvidiaModel: config.nvidiaModel?.trim() || "", openrouterModel: config.openrouterModel?.trim() || "",
  };
  if (!Object.values(safe).some(Boolean)) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(safe), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

export function decryptLlmConfig(raw: string | null): Partial<LLMConfig> {
  if (!raw) return {};
  const bytes = Buffer.from(raw, "base64");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
}
