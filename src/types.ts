export type FolderMode = 'send' | 'share' | 'request';

export interface UploadUrls {
  head: string;
  tail: string;
  path: string;
  signatures: string[];
  headers: Record<string, string>;
}

export interface WebFolderFile {
  filepath: string;
  filesize: number;
  /** v3 file identifier (same value as legacy fid). */
  fileId: string;
  /** Backward-compatible alias for fileId. */
  fid: string;
  chunkSize: number;
  chunks: number;
  freeDownloadHours: number;
  uploadUrls: UploadUrls;
}

export interface WebFolder {
  /** v3 folder identifier (same value as legacy webfolderId). */
  folderId: string;
  /** Backward-compatible alias for folderId. */
  webfolderId: string;
  /** Shareable URL including #secretKey fragment. */
  folderUrl: string;
  /** Backward-compatible alias for folderUrl. */
  webfolderUrl: string;
  secretKey: string;
  /** v3 upload status auth token (same value as legacy apiAuth). */
  uploadAuth: string;
  /** Backward-compatible alias for uploadAuth. */
  apiAuth: string;
  mode: FolderMode;
  retentionHours: number;
  files: WebFolderFile[];
}

export interface EmptyFolder {
  folderId: string;
  folderUrl: string;
  folderUrlBase: string;
  mode: FolderMode;
  uploadRequiredWithinHours: number;
  files: [];
}

export interface CreateWebFolderOptions {
  title?: string;
  mode?: FolderMode;
  files: Array<string | { filepath: string; mimetype?: string }>;
  /** OAuth 2.0 Bearer access token. Defaults to FILEKIWI_ACCESS_TOKEN or saved CLI login. */
  accessToken?: string;
}

export interface CreateEmptyFolderOptions {
  title?: string;
  mode?: 'send' | 'share';
}

export interface StartUploadOptions {
  resume?: boolean;
  /** Optional OAuth 2.0 Bearer access token for upload-status expiration extension. */
  accessToken?: string;
  onProgress?: (file: WebFolderFile, uploaded: number, total: number) => void;
  onFileComplete?: (file: WebFolderFile) => void;
  onError?: (file: WebFolderFile, error: Error) => void;
}

export interface GenerateKeysResult {
  secretKey: string;
  ske: string;
  encryptFilename: (name: string) => Promise<string>;
}

export interface StoredOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string;
  clientId: string;
  authOrigin: string;
}

export interface LoginOptions {
  authOrigin?: string;
  clientId?: string;
  scope?: string;
  openBrowser?: boolean;
  timeoutMs?: number;
  onAuthUrl?: (url: string) => void;
}

export interface AuthStatus {
  authenticated: boolean;
  source: 'env' | 'file' | 'none';
  authFile: string;
  clientId?: string;
  scope?: string;
  expiresAt?: number;
  hasRefreshToken: boolean;
}
