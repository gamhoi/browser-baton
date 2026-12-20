#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';

function parseArgs(argv) {
  const args = { zipPath: '', target: 'all', notes: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--target' && i + 1 < argv.length) {
      args.target = argv[++i];
    } else if (token === '--notes' && i + 1 < argv.length) {
      args.notes = argv[++i];
    } else if (!token.startsWith('--') && !args.zipPath) {
      args.zipPath = token;
    }
  }
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function missingEnv(keys) {
  return keys.filter((k) => !process.env[k] || !process.env[k].trim());
}

async function readJsonSafe(resp) {
  const text = await resp.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function publishChromeWebStore(zipBytes) {
  const required = [
    'CWS_CLIENT_ID',
    'CWS_CLIENT_SECRET',
    'CWS_REFRESH_TOKEN',
    'CWS_PUBLISHER_ID',
    'CWS_ITEM_ID',
  ];
  const missing = missingEnv(required);
  if (missing.length > 0) {
    console.log(`[cws] Skipped (missing secrets: ${missing.join(', ')})`);
    return;
  }

  const clientId = process.env.CWS_CLIENT_ID.trim();
  const clientSecret = process.env.CWS_CLIENT_SECRET.trim();
  const refreshToken = process.env.CWS_REFRESH_TOKEN.trim();
  const publisherId = process.env.CWS_PUBLISHER_ID.trim();
  const itemId = process.env.CWS_ITEM_ID.trim();

  // 1. Exchange refresh token for access token
  const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const tokenData = await readJsonSafe(tokenResp);
  if (!tokenResp.ok || !tokenData?.access_token) {
    throw new Error(
      `[cws] Failed to obtain access token (${tokenResp.status}): ${JSON.stringify(tokenData)}`,
    );
  }
  const accessToken = tokenData.access_token;

  // 2. Upload zip via Chrome Web Store API v2
  const uploadUrl = `https://chromewebstore.googleapis.com/upload/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(itemId)}:upload`;
  console.log(`[cws] Uploading package (${zipBytes.byteLength} bytes) to item ${itemId}...`);
  const uploadResp = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/zip',
    },
    body: zipBytes,
  });
  const uploadData = await readJsonSafe(uploadResp);
  if (!uploadResp.ok) {
    throw new Error(
      `[cws] Upload failed (${uploadResp.status}): ${JSON.stringify(uploadData)}`,
    );
  }

  let uploadState = uploadData?.uploadState;
  console.log(`[cws] Upload response state: ${uploadState ?? 'UNKNOWN'}`);

  if (uploadState === 'FAILED') {
    throw new Error(`[cws] Upload validation failed: ${JSON.stringify(uploadData)}`);
  }

  // Poll fetchStatus if processing asynchronously
  if (uploadState === 'IN_PROGRESS') {
    const statusUrl = `https://chromewebstore.googleapis.com/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(itemId)}:fetchStatus`;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      await sleep(3000);
      const statusResp = await fetch(statusUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const statusData = await readJsonSafe(statusResp);
      if (!statusResp.ok) {
        throw new Error(
          `[cws] fetchStatus failed (${statusResp.status}): ${JSON.stringify(statusData)}`,
        );
      }
      uploadState = statusData?.lastAsyncUploadState;
      console.log(`[cws] Async upload state: ${uploadState ?? 'UNKNOWN'}`);
      if (uploadState === 'SUCCEEDED') break;
      if (uploadState === 'FAILED') {
        throw new Error(`[cws] Async upload failed: ${JSON.stringify(statusData)}`);
      }
    }
    if (uploadState !== 'SUCCEEDED') {
      throw new Error(`[cws] Timed out waiting for upload processing (last state: ${uploadState})`);
    }
  }

  // 3. Submit item for publish / review
  const publishUrl = `https://chromewebstore.googleapis.com/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(itemId)}:publish`;
  console.log('[cws] Submitting item for publish/review...');
  const publishResp = await fetch(publishUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  const publishData = await readJsonSafe(publishResp);
  if (!publishResp.ok) {
    throw new Error(
      `[cws] Publish failed (${publishResp.status}): ${JSON.stringify(publishData)}`,
    );
  }
  console.log(`[cws] Publish submitted: ${JSON.stringify(publishData)}`);
}

function extractOperationId(locationHeader) {
  if (!locationHeader) return null;
  const trimmed = locationHeader.trim();
  const segments = trimmed.split('/').filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : null;
}

async function publishEdgeAddons(zipBytes, notes) {
  const required = ['EDGE_CLIENT_ID', 'EDGE_API_KEY', 'EDGE_PRODUCT_ID'];
  const missing = missingEnv(required);
  if (missing.length > 0) {
    console.log(`[edge] Skipped (missing secrets: ${missing.join(', ')})`);
    return;
  }

  const clientId = process.env.EDGE_CLIENT_ID.trim();
  const apiKey = process.env.EDGE_API_KEY.trim();
  const productId = process.env.EDGE_PRODUCT_ID.trim();
  const authHeaders = {
    Authorization: `ApiKey ${apiKey}`,
    'X-ClientID': clientId,
  };

  // 1. Upload draft package
  const uploadUrl = `https://api.addons.microsoftedge.microsoft.com/v1/products/${encodeURIComponent(productId)}/submissions/draft/package`;
  console.log(`[edge] Uploading package (${zipBytes.byteLength} bytes) to product ${productId}...`);
  const uploadResp = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/zip',
    },
    body: zipBytes,
  });
  if (!uploadResp.ok) {
    const body = await readJsonSafe(uploadResp);
    throw new Error(`[edge] Upload failed (${uploadResp.status}): ${JSON.stringify(body)}`);
  }

  const uploadOpId = extractOperationId(uploadResp.headers.get('location'));
  if (!uploadOpId) {
    throw new Error('[edge] Upload response did not include Location operation ID');
  }
  console.log(`[edge] Upload accepted (operation ${uploadOpId}). Polling status...`);

  // 2. Poll package upload operation
  const uploadOpUrl = `https://api.addons.microsoftedge.microsoft.com/v1/products/${encodeURIComponent(productId)}/submissions/draft/package/operations/${encodeURIComponent(uploadOpId)}`;
  let uploadStatus = '';
  const uploadDeadline = Date.now() + 90_000;
  while (Date.now() < uploadDeadline) {
    await sleep(3000);
    const opResp = await fetch(uploadOpUrl, { headers: authHeaders });
    const opData = await readJsonSafe(opResp);
    if (!opResp.ok) {
      throw new Error(`[edge] Upload status failed (${opResp.status}): ${JSON.stringify(opData)}`);
    }
    uploadStatus = String(opData?.status ?? '');
    console.log(`[edge] Upload operation status: ${uploadStatus || 'UNKNOWN'}`);
    if (uploadStatus === 'Succeeded') break;
    if (uploadStatus === 'Failed') {
      throw new Error(`[edge] Upload validation failed: ${JSON.stringify(opData)}`);
    }
  }
  if (uploadStatus !== 'Succeeded') {
    throw new Error(`[edge] Timed out waiting for upload operation (last status: ${uploadStatus})`);
  }

  // 3. Submit draft for certification / publish
  const certNotes =
    notes ||
    'Automated CI release. Local MCP bridge over 127.0.0.1 loopback (npx -y browser-baton@latest).';
  const submitUrl = `https://api.addons.microsoftedge.microsoft.com/v1/products/${encodeURIComponent(productId)}/submissions`;
  console.log('[edge] Submitting draft for certification/publish...');
  const submitResp = await fetch(submitUrl, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ notes: certNotes }),
  });
  if (!submitResp.ok) {
    const body = await readJsonSafe(submitResp);
    throw new Error(`[edge] Submit failed (${submitResp.status}): ${JSON.stringify(body)}`);
  }

  const submitOpId = extractOperationId(submitResp.headers.get('location'));
  if (!submitOpId) {
    console.log('[edge] Submission accepted (no operation Location header returned).');
    return;
  }

  // 4. Poll submission operation
  const submitOpUrl = `https://api.addons.microsoftedge.microsoft.com/v1/products/${encodeURIComponent(productId)}/submissions/operations/${encodeURIComponent(submitOpId)}`;
  const submitDeadline = Date.now() + 60_000;
  while (Date.now() < submitDeadline) {
    await sleep(3000);
    const opResp = await fetch(submitOpUrl, { headers: authHeaders });
    const opData = await readJsonSafe(opResp);
    if (!opResp.ok) {
      throw new Error(`[edge] Submit status failed (${opResp.status}): ${JSON.stringify(opData)}`);
    }
    const status = String(opData?.status ?? '');
    console.log(`[edge] Submit operation status: ${status || 'UNKNOWN'}`);
    if (status === 'Succeeded' || status === 'InProgress') {
      console.log(`[edge] Submission complete (${status}).`);
      return;
    }
    if (status === 'Failed') {
      throw new Error(`[edge] Submission failed: ${JSON.stringify(opData)}`);
    }
  }
  console.log('[edge] Submission still processing after polling window; check Partner Center.');
}

async function main() {
  const { zipPath, target, notes } = parseArgs(process.argv.slice(2));
  if (!zipPath) {
    console.error('Usage: node scripts/publish-stores.mjs <zipPath> [--target chrome|edge|all] [--notes "..."]');
    process.exit(1);
  }
  if (!['chrome', 'edge', 'all'].includes(target)) {
    console.error(`Invalid --target "${target}". Expected chrome, edge, or all.`);
    process.exit(1);
  }

  const resolvedZip = path.resolve(zipPath);
  const zipBytes = await fs.readFile(resolvedZip);

  if (target === 'chrome' || target === 'all') {
    await publishChromeWebStore(zipBytes);
  }
  if (target === 'edge' || target === 'all') {
    await publishEdgeAddons(zipBytes, notes);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
