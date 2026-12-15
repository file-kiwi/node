# @file-kiwi/node

Node.js library and CLI for uploading E2E encrypted files to [file.kiwi](https://file.kiwi) via **api.file.kiwi v3**.

- **Direct file uploads (`POST /v3/folders` with `files[]`):** Uses **OAuth 2.0 (PKCE)** with your `file.kiwi` account (`filekiwi login`). Standard verified member limits are **50 folders/day**, **100 files/day**, and **no total size limit** (email `api@file.kiwi` to request higher limits).
- **Empty WebFolder creation (`--empty` / `createEmptyFolder()`):** Requires **no authentication** — creates a link for browser upload.

For complete API documentation, OAuth 2.0 endpoints, and policies, see the [API docs](https://file.kiwi/api).

## Install

```bash
npm install @file-kiwi/node
```

## CLI Usage

```bash
# 1. Sign in once (opens browser for OAuth 2.0 PKCE approval)
npx @file-kiwi/node login

# 2. Upload files
npx @file-kiwi/node file1.txt file2.pdf image.png

# With a custom title
npx @file-kiwi/node --title "Project assets" file1.zip file2.zip

# Create an empty WebFolder for browser upload (no login required)
npx @file-kiwi/node --empty --title "Drop files here"

# Resume an interrupted upload
npx @file-kiwi/node --resume <webfolderId>

# Check auth status or sign out
npx @file-kiwi/node status
npx @file-kiwi/node logout
```

Or install globally to use the short command:

```bash
npm install -g @file-kiwi/node
filekiwi login
filekiwi file1.txt file2.pdf
```

### Piping & Headless Environments

When piped or used in a script, the CLI outputs only the URL to stdout and progress to stderr. In headless environments, either run `filekiwi login` once on the host or set `FILEKIWI_ACCESS_TOKEN`.

```bash
URL=$(filekiwi report.pdf)
filekiwi build.zip | pbcopy
```

## Library Usage

### Direct Upload (OAuth 2.0 PKCE)

```js
import { login, createWebFolder, startUpload } from '@file-kiwi/node';

// Sign in interactively once (saved to ~/.config/filekiwi/auth.json),
// or pass accessToken directly / set FILEKIWI_ACCESS_TOKEN.
await login();

const webfolder = await createWebFolder({
  title: 'My files',
  files: [
    { filepath: '/path/to/report.pdf' },
    { filepath: '/path/to/video.mp4' },
  ],
});

console.log(webfolder.folderUrl); // https://file.kiwi/abc123#secretKey

await startUpload(webfolder, {
  onProgress: (file, uploaded, total) => {
    console.log(`${file.fileId}: ${uploaded}/${total} chunks`);
  },
  onFileComplete: (file) => {
    console.log(`${file.fileId} complete`);
  },
});
```

### Empty WebFolder (No Auth)

```js
import { createEmptyFolder } from '@file-kiwi/node';

const folder = await createEmptyFolder({ title: 'Large transfer', mode: 'send' });
console.log(folder.folderUrl);
```

## Daily Limits

- **50 folders / day** (UTC)
- **100 files / day** (UTC, max 10 files per folder)
- **No total size limit** (up to 999 GiB per file)
- Allowed file types match logged-in web uploads on `file.kiwi`.
- Need higher daily limits? Email **[api@file.kiwi](mailto:api@file.kiwi)** with your account email and use case.
