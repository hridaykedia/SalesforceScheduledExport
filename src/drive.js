import { google } from "googleapis";
import { Readable } from "node:stream";

/**
 * Get an authenticated Drive API client using the function's default
 * service account. The service account must be a member of the Shared
 * Drive that contains the target folder (service accounts cannot own
 * files in personal Drives due to storage quota limitations).
 */
export async function getDriveClient() {
  const auth = new google.auth.GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/drive"],
  });
  return google.drive({ version: "v3", auth });
}

/**
 * Check if a file with the given name already exists in the folder.
 * Supports files in Shared Drives.
 */
export async function fileExists(drive, folderId, name) {
  const escapedName = name.replace(/'/g, "\\'");
  const res = await drive.files.list({
    q: `name = '${escapedName}' and '${folderId}' in parents and trashed = false`,
    fields: "files(id, name)",
    pageSize: 1,
    // Shared Drive support
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  return (res.data.files?.length ?? 0) > 0;
}

/**
 * Upload a file to Drive by streaming a web-standard ReadableStream
 * (from fetch response.body) directly through the resumable upload.
 * Supports Shared Drives.
 */
export async function uploadStreamToDrive({ drive, folderId, name, webStream }) {
  // Convert the Web ReadableStream from fetch into a Node Readable stream
  const nodeStream = Readable.fromWeb(webStream);

  const res = await drive.files.create({
    requestBody: {
      name,
      parents: [folderId],
    },
    media: {
      mimeType: "application/zip",
      body: nodeStream,
    },
    fields: "id, name, size",
    // Shared Drive support — REQUIRED when writing to a Shared Drive
    supportsAllDrives: true,
  });

  console.log(
    `[drive] Uploaded ${res.data.name} (${res.data.size} bytes) id=${res.data.id}`
  );
  return res.data;
}

/**
 * Delete files in the folder older than `retentionDays`.
 * Supports Shared Drives.
 */
export async function pruneOldFiles(drive, folderId, retentionDays) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffIso = cutoff.toISOString();

  let pageToken;
  let deleted = 0;

  do {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false and createdTime < '${cutoffIso}'`,
      fields: "nextPageToken, files(id, name, createdTime)",
      pageSize: 100,
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

    for (const file of res.data.files ?? []) {
      console.log(`[drive] Pruning ${file.name} (created ${file.createdTime})`);
      await drive.files.update({
        fileId: file.id,
        requestBody: { trashed: true },
        supportsAllDrives: true,
      });
      deleted++;
    }

    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  console.log(`[drive] Pruned ${deleted} old file(s)`);
  return deleted;
}
