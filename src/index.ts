import fs from 'fs';
import path from 'path';
import {
  Keychain, bufferToStream, arrayToB64, encryptFileStream,
} from './crypto.js';
import {
  getAccessToken,
  getAuthStatus,
  login,
  logout,
  refreshStoredTokens,
} from './auth.js';
import type {
  WebFolder,
  WebFolderFile,
  EmptyFolder,
  CreateWebFolderOptions,
  CreateEmptyFolderOptions,
  StartUploadOptions,
  GenerateKeysResult,
} from './types.js';

export type {
  FolderMode,
  WebFolder,
  WebFolderFile,
  EmptyFolder,
  UploadUrls,
  CreateWebFolderOptions,
  CreateEmptyFolderOptions,
  StartUploadOptions,
  GenerateKeysResult,
  StoredOAuthTokens,
  LoginOptions,
  AuthStatus,
} from './types.js';

export { login, logout, getAccessToken, getAuthStatus, refreshStoredTokens };

const API_BASE = (process.env.FILEKIWI_API || 'https://api.file.kiwi').replace(/\/+$/, '');

// --- Helpers ---

function buildChunkOrder(total: number): number[] {
  if (total <= 1) return [0];
  const order = [0, total - 1];
  for (let i = 1; i < total - 1; i++) order.push(i);
  return order;
}

// --- Public API ---

/**
 * Create an empty WebFolder for browser upload (no authentication required).
 * Users open the returned folderUrl in a browser and upload within 24 hours.
 */
export async function createEmptyFolder(options: CreateEmptyFolderOptions = {}): Promise<EmptyFolder> {
  const res = await fetch(`${API_BASE}/v3/folders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(options.title ? { title: options.title } : {}),
      mode: options.mode || 'send',
      encryption: { keyStrategy: 'server_generated' },
    }),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}) as any);
    throw new Error(body.message || body.error || `API returned ${res.status}`);
  }

  return (await res.json()) as EmptyFolder;
}

/**
 * Create a v3 WebFolder with files for direct API upload.
 * Requires an OAuth 2.0 (PKCE) Bearer access token (run `filekiwi login`,
 * set `FILEKIWI_ACCESS_TOKEN`, or pass `options.accessToken`).
 */
export async function createWebFolder(options: CreateWebFolderOptions): Promise<WebFolder> {
  const accessToken = await getAccessToken({ accessToken: options.accessToken });
  if (!accessToken) {
    throw new Error(
      'OAuth 2.0 authentication is required for API file uploads. Run "filekiwi login" or set FILEKIWI_ACCESS_TOKEN.'
    );
  }

  const fileEntries: Array<{ filepath: string; filename: string; filesize: number; mimetype?: string }> = [];
  for (const fp of options.files) {
    const filepath = typeof fp === 'string' ? fp : fp.filepath;
    const mimetype = typeof fp === 'string' ? undefined : fp.mimetype;
    const resolved = path.resolve(filepath);
    if (!fs.existsSync(resolved)) throw new Error(`File not found: ${filepath}`);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw new Error(`Not a file: ${filepath}`);
    fileEntries.push({
      filepath: resolved,
      filename: path.basename(resolved),
      filesize: stat.size,
      mimetype,
    });
  }

  let title = options.title;
  if (!title) {
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate());
    title = `${mm}/${dd} WebFolder`;
  }

  // Generate encryption key
  const keychain = new Keychain(null, null);
  const secretKey: string = keychain.keyB64;

  const secretKeyBytes = new TextEncoder().encode(secretKey);
  const skeStream = await keychain.encryptStream(bufferToStream(Buffer.from(secretKeyBytes)));
  const skeBuffer = new Uint8Array(await new Response(skeStream).arrayBuffer());
  const ske = arrayToB64(skeBuffer);

  // Encrypt filenames
  const encryptedFilenames: string[] = [];
  for (const entry of fileEntries) {
    const nameBytes = new TextEncoder().encode(entry.filename);
    const encStream = await keychain.encryptStream(bufferToStream(Buffer.from(nameBytes)));
    const encBuf = new Uint8Array(await new Response(encStream).arrayBuffer());
    encryptedFilenames.push(arrayToB64(encBuf));
  }

  // Create webfolder via v3 API
  const res = await fetch(`${API_BASE}/v3/folders`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      title,
      mode: options.mode || 'send',
      encryption: { ske },
      files: fileEntries.map((f, idx) => ({
        filename: encryptedFilenames[idx],
        filesize: f.filesize,
        ...(f.mimetype ? { mimetype: f.mimetype } : {}),
      })),
    }),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}) as any);
    if (res.status === 401) {
      throw new Error(
        body.message ||
          'Authentication failed or token expired. Run "filekiwi login" to re-authenticate.'
      );
    }
    throw new Error(body.message || body.error || `API returned ${res.status}`);
  }

  const data = (await res.json()) as any;
  const folderId: string = data.folderId;
  const folderUrl = `${data.folderUrl}#${secretKey}`;
  const uploadAuth: string = data.uploadAuth || '';

  const webfolder: WebFolder = {
    folderId,
    webfolderId: folderId,
    folderUrl,
    webfolderUrl: folderUrl,
    secretKey,
    uploadAuth,
    apiAuth: uploadAuth,
    mode: data.mode || options.mode || 'send',
    retentionHours: data.retentionHours || 90,
    files: data.files.map((meta: any, i: number) => {
      const { filename: _enc, fileId, ...rest } = meta;
      const id = fileId || meta.fid;
      return {
        ...rest,
        fileId: id,
        fid: id,
        filepath: fileEntries[i].filepath,
        filesize: fileEntries[i].filesize,
      };
    }),
  };

  return webfolder;
}

export async function startUpload(webfolder: WebFolder, options: StartUploadOptions = {}): Promise<void> {
  const { resume = false, onProgress, onFileComplete, onError } = options;
  const folderId = webfolder.folderId || webfolder.webfolderId;
  const uploadAuth = webfolder.uploadAuth || webfolder.apiAuth || '';
  const accessToken = await getAccessToken({ accessToken: options.accessToken }).catch(() => null);
  const statusHeaders: Record<string, string> = accessToken
    ? { Authorization: `Bearer ${accessToken}` }
    : {};

  // If resume, query v3 API for each file's status
  const skipChunks: Array<'complete' | Set<number>> = [];
  if (resume) {
    for (const file of webfolder.files) {
      const fileId = file.fileId || file.fid;
      const checkUrl = `${API_BASE}/v3/folders/${encodeURIComponent(folderId)}/files/${encodeURIComponent(fileId)}/upload-status`;
      const checkRes = await fetch(checkUrl, { headers: statusHeaders });
      const checkData = (await checkRes.json()) as { complete: boolean; missing: number[] };

      if (checkData.complete) {
        skipChunks.push('complete');
        continue;
      }

      const missingSet = new Set(checkData.missing);
      const uploaded = new Set<number>();
      for (let c = 1; c <= file.chunks; c++) {
        if (!missingSet.has(c)) uploaded.add(c);
      }
      skipChunks.push(uploaded);
    }
  }

  for (let i = 0; i < webfolder.files.length; i++) {
    const meta = webfolder.files[i];
    const fileId = meta.fileId || meta.fid;

    if (skipChunks[i] === 'complete') {
      onProgress?.(meta, meta.chunks, meta.chunks);
      onFileComplete?.(meta);
      continue;
    }

    let fileHandle: fs.promises.FileHandle;
    try {
      fileHandle = await fs.promises.open(meta.filepath, 'r');
    } catch (e) {
      const err = new Error(`Cannot read file: ${meta.filepath} (${(e as Error).message})`);
      if (onError) { onError(meta, err); continue; }
      throw err;
    }

    try {
      const allChunks = buildChunkOrder(meta.chunks);

      const skip = skipChunks[i] || new Set<number>();
      const remaining = typeof skip === 'string' ? [] : allChunks.filter((c) => !skip.has(c + 1));
      let uploaded = typeof skip === 'object' ? skip.size : 0;

      for (const c of remaining) {
        const start = c * meta.chunkSize;
        const end = Math.min(start + meta.chunkSize, meta.filesize);
        const length = end - start;
        const plainChunk = Buffer.alloc(length);
        await fileHandle.read(plainChunk, 0, length, start);

        const plainStream = bufferToStream(plainChunk);
        const encryptedStream = await encryptFileStream(plainStream, webfolder.secretKey);
        const encryptedBlob = new Uint8Array(await new Response(encryptedStream).arrayBuffer());

        const chunkNum = ('00000' + (c + 1)).slice(-5);
        const url = `${meta.uploadUrls.head}${meta.uploadUrls.path}/${chunkNum}?${meta.uploadUrls.tail}&X-Amz-Signature=${meta.uploadUrls.signatures[c]}`;

        const uploadRes = await fetch(url, {
          method: 'PUT',
          body: encryptedBlob,
          headers: {
            'Content-Length': String(encryptedBlob.length),
            ...meta.uploadUrls.headers,
          },
        });

        if (!uploadRes.ok) {
          const err = new Error(`Upload failed for ${path.basename(meta.filepath)} chunk ${c + 1}: ${uploadRes.status}`);
          if (onError) { onError(meta, err); return; }
          throw err;
        }

        uploaded++;
        onProgress?.(meta, uploaded, meta.chunks);
      }
    } finally {
      await fileHandle.close();
    }

    // Verify completion on v3
    const query = uploadAuth ? `?uploadAuth=${encodeURIComponent(uploadAuth)}` : '';
    const checkUrl = `${API_BASE}/v3/folders/${encodeURIComponent(folderId)}/files/${encodeURIComponent(fileId)}/upload-status${query}`;
    await fetch(checkUrl, { headers: statusHeaders });

    onFileComplete?.(meta);
  }
}

export async function encryptChunk(chunk: Buffer | Uint8Array, secretKey: string): Promise<Uint8Array> {
  const plainStream = bufferToStream(chunk);
  const encryptedStream = await encryptFileStream(plainStream, secretKey);
  return new Uint8Array(await new Response(encryptedStream).arrayBuffer());
}

export async function generateKeys(): Promise<GenerateKeysResult> {
  const keychain = new Keychain(null, null);
  const secretKey: string = keychain.keyB64;

  const secretKeyBytes = new TextEncoder().encode(secretKey);
  const skeStream = await keychain.encryptStream(bufferToStream(Buffer.from(secretKeyBytes)));
  const skeBuffer = new Uint8Array(await new Response(skeStream).arrayBuffer());
  const ske = arrayToB64(skeBuffer);

  return {
    secretKey,
    ske,
    encryptFilename: async (name: string) => {
      const nameBytes = new TextEncoder().encode(name);
      const encStream = await keychain.encryptStream(bufferToStream(Buffer.from(nameBytes)));
      const encBuf = new Uint8Array(await new Response(encStream).arrayBuffer());
      return arrayToB64(encBuf);
    },
  };
}
