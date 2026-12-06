import { apiFetch, getAuthToken } from './api.js';

async function computeClientSha256(file) {
  try {
    if (!window.crypto?.subtle || file.size > 35 * 1024 * 1024) return '';
    const buf = await file.arrayBuffer();
    const hashBuf = await window.crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return '';
  }
}

function xhrSend({ method, url, body, headers = {}, timeoutMs = 120_000, onProgress }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    Object.entries(headers).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(ev.loaded, ev.total);
      }
    };
    xhr.onload = () => {
      const text = xhr.responseText || '';
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        const xmlMatch = text.match(/<Message>([^<]{1,240})<\/Message>/i);
        data = xmlMatch ? { error: xmlMatch[1].trim() } : { raw: text };
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        const err = new Error(data.error || `Upload failed (${xhr.status})`);
        err.status = xhr.status;
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error('Network error during file upload.'));
    xhr.ontimeout = () => reject(new Error('Upload timed out.'));
    xhr.timeout = timeoutMs;
    xhr.send(body);
  });
}

async function withUploadRetry(fn, maxRetries = 3) {
  let lastErr;
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (err?.status && err.status >= 400 && err.status < 500) {
        throw err;
      }
      if (attempt < maxRetries - 1) {
        await new Promise((r) => setTimeout(r, 600 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastErr;
}

function inferUploadMimeType(file) {
  if (file?.type && file.type !== 'application/octet-stream') return file.type;
  const name = String(file?.name || '').toLowerCase();
  if (name.endsWith('.pdf')) return 'application/pdf';
  if (name.endsWith('.doc')) return 'application/msword';
  if (name.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (name.endsWith('.ppt')) return 'application/vnd.ms-powerpoint';
  if (name.endsWith('.pptx')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (name.endsWith('.zip')) return 'application/zip';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.mp4')) return 'video/mp4';
  if (name.endsWith('.webm')) return 'video/webm';
  return file?.type || 'application/octet-stream';
}

export async function uploadFileResilient({
  contentId,
  file,
  isPreview = false,
  setAsCover = false,
  onProgress,
}) {
  const token = await getAuthToken();
  const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
  const mimeType = inferUploadMimeType(file);
  const sha256Hash = await computeClientSha256(file);

  const init = await apiFetch('/api/creator/uploads/presign', {
    method: 'POST',
    body: {
      contentId,
      fileName: file.name,
      mimeType,
      sizeBytes: file.size,
      sha256Hash,
      setAsCover,
    },
  });

  if (init.mode === 'duplicate') {
    onProgress?.(100);
    return init;
  }

  if (init.mode === 'presigned' && init.uploadUrl) {
    await withUploadRetry(() =>
      xhrSend({
        method: 'PUT',
        url: init.uploadUrl,
        body: file,
        headers: { 'Content-Type': init.contentType || mimeType },
        timeoutMs: 600_000,
        onProgress: (loaded, total) => {
          onProgress?.(Math.min(96, Math.round((loaded / Math.max(1, total)) * 96)));
        },
      })
    );
    const completed = await apiFetch('/api/creator/uploads/complete', {
      method: 'POST',
      body: {
        contentId,
        objectKey: init.objectKey,
        originalName: file.name,
        mimeType,
        sizeBytes: file.size,
        sha256Hash,
        isPreview,
        setAsCover,
      },
    });
    onProgress?.(100);
    return completed;
  }

  const chunkSize = init.chunkSizeBytes || 2 * 1024 * 1024;
  if (file.size > 4 * 1024 * 1024) {
    const totalChunks = Math.ceil(file.size / chunkSize);
    for (let idx = 0; idx < totalChunks; idx += 1) {
      const start = idx * chunkSize;
      const end = Math.min(file.size, start + chunkSize);
      const blob = file.slice(start, end);
      await withUploadRetry(() => {
        const fd = new FormData();
        fd.append('uploadId', init.uploadId);
        fd.append('chunkIndex', String(idx));
        fd.append('chunk', blob, `chunk-${idx}.part`);
        return xhrSend({
          method: 'POST',
          url: '/api/creator/uploads/chunk',
          body: fd,
          headers: authHeaders,
          onProgress: (loaded) => {
            const overall = Math.min(95, Math.round(((start + loaded) / Math.max(1, file.size)) * 95));
            onProgress?.(overall);
          },
        });
      });
    }
    const assembled = await apiFetch('/api/creator/uploads/chunk/complete', {
      method: 'POST',
      body: {
        contentId,
        uploadId: init.uploadId,
        totalChunks,
        originalName: file.name,
        mimeType,
        isPreview,
        setAsCover,
      },
    });
    onProgress?.(100);
    return assembled;
  }

  const normalizedFile = file.type === mimeType ? file : new File([file], file.name, { type: mimeType });
  const res = await withUploadRetry(() => {
    const fd = new FormData();
    fd.append('file', normalizedFile);
    fd.append('isPreview', isPreview ? 'true' : 'false');
    if (setAsCover) fd.append('setAsCover', 'true');
    return xhrSend({
      method: 'POST',
      url: `/api/creator/contents/${contentId}/files`,
      body: fd,
      headers: authHeaders,
      onProgress: (loaded, total) => {
        onProgress?.(Math.min(99, Math.round((loaded / Math.max(1, total)) * 99)));
      },
    });
  });
  onProgress?.(100);
  return res;
}
