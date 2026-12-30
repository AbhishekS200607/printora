import { env } from '../config/env.js';
import { getSupabaseAdmin, localStore } from '../config/supabase.js';
import { randomToken } from '../utils/crypto.js';
import { Errors } from '../utils/errors.js';

/**
 * Ephemeral private PDF storage service.
 * Never makes documents publicly accessible; uses short-lived signed URLs/tokens.
 */
export const storageService = {
  async uploadTempPdf(storagePath, buffer) {
    if (!env.localDevMode) {
      const { error } = await getSupabaseAdmin()
        .storage
        .from(env.supabaseStorageBucket)
        .upload(storagePath, buffer, {
          contentType: 'application/pdf',
          upsert: false
        });
      if (error) throw Errors.storageFailure(error.message);
      return storagePath;
    }

    localStore.file_blobs.set(storagePath, Buffer.from(buffer));
    return storagePath;
  },

  async createSignedDownloadToken(storagePath, ttlSeconds = env.pdfSignedUrlTtlSeconds) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .storage
        .from(env.supabaseStorageBucket)
        .createSignedUrl(storagePath, ttlSeconds);
      if (error) throw Errors.storageFailure(error.message);
      return { url: data.signedUrl, expiresIn: ttlSeconds };
    }

    if (!localStore.file_blobs.has(storagePath)) {
      throw Errors.notFound('Temporary PDF');
    }
    const token = randomToken(24);
    localStore.signed_tokens.set(token, {
      storagePath,
      expiresAt: Date.now() + ttlSeconds * 1000
    });
    return {
      url: `/api/files/signed/${token}`,
      expiresIn: ttlSeconds
    };
  },

  getLocalSignedFile(token) {
    const entry = localStore.signed_tokens.get(token);
    if (!entry || entry.expiresAt < Date.now()) {
      localStore.signed_tokens.delete(token);
      return null;
    }
    const buffer = localStore.file_blobs.get(entry.storagePath);
    if (!buffer) return null;
    return buffer;
  },

  async downloadTempPdf(storagePath) {
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .storage
        .from(env.supabaseStorageBucket)
        .download(storagePath);
      if (error) throw Errors.storageFailure(error.message);
      return Buffer.from(await data.arrayBuffer());
    }
    const buf = localStore.file_blobs.get(storagePath);
    if (!buf) throw Errors.notFound('Temporary PDF');
    return buf;
  },

  async deleteTempPdf(storagePath) {
    if (!env.localDevMode) {
      const { error } = await getSupabaseAdmin()
        .storage
        .from(env.supabaseStorageBucket)
        .remove([storagePath]);
      if (error) throw Errors.storageFailure(error.message);
      return true;
    }
    localStore.file_blobs.delete(storagePath);
    return true;
  }
};
