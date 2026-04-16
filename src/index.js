import functions from "@google-cloud/functions-framework";
import { getSecrets } from "./secrets.js";
import {
  soapLogin,
  getExportPaths,
  startExportDownload,
  filenameFromPath,
  SalesforceRateLimitError,
} from "./salesforce.js";
import {
  getDriveClient,
  fileExists,
  uploadStreamToDrive,
  pruneOldFiles,
} from "./drive.js";
import { sendEmail } from "./notify.js";

const MAX_RETRIES = 3;
const RATE_LIMIT_BACKOFF_MS = [60_000, 180_000, 300_000];
const RETENTION_DAYS = parseInt(process.env.RETENTION_DAYS ?? "90", 10);

/**
 * Load all required secrets once and cache them for the function's lifetime.
 */
async function loadConfig() {
  return getSecrets([
    "SF_USERNAME",
    "SF_PASSWORD_WITH_TOKEN",
    "SF_INSTANCE_URL",
    "DRIVE_FOLDER_ID",
    "NOTIFY_EMAIL",
  ]);
}

/**
 * Main backup flow.
 */
async function salesforceBackup() {
  console.log("[main] Starting Salesforce backup");
  const startedAt = Date.now();

  const config = await loadConfig();
  let savedFiles = [];

  try {
    const initialLogin = await soapLogin({
      username: config.SF_USERNAME,
      passwordWithToken: config.SF_PASSWORD_WITH_TOKEN,
    });

    const paths = await getExportPaths({
      sessionId: initialLogin.sessionId,
      orgId: initialLogin.orgId,
      instanceUrl: config.SF_INSTANCE_URL,
    });

    const drive = await getDriveClient();
    const today = new Date().toISOString().slice(0, 10);
    const skipped429 = [];

    for (const path of paths) {
      const fileName = filenameFromPath(path);
      const localName = `salesforce-${today}-${fileName}`;

      if (await fileExists(drive, config.DRIVE_FOLDER_ID, localName)) {
        console.log(`[main] Skipping ${localName} — already exists`);
        continue;
      }

      let attempt = 0;
      let success = false;

      while (attempt < MAX_RETRIES && !success) {
        attempt++;

        const { sessionId, orgId } = await soapLogin({
          username: config.SF_USERNAME,
          passwordWithToken: config.SF_PASSWORD_WITH_TOKEN,
        });

        try {
          console.log(
            `[main] Attempt ${attempt}/${MAX_RETRIES} for ${fileName}`
          );
          const response = await startExportDownload({
            path,
            sessionId,
            orgId,
            instanceUrl: config.SF_INSTANCE_URL,
          });

          if (!response.body) {
            throw new Error(`Download for ${fileName} returned no body`);
          }

          await uploadStreamToDrive({
            drive,
            folderId: config.DRIVE_FOLDER_ID,
            name: localName,
            webStream: response.body,
          });

          savedFiles.push(localName);
          success = true;
        } catch (e) {
          const isRateLimit =
            e instanceof SalesforceRateLimitError || e.status === 429;

          if (isRateLimit) {
            if (attempt >= MAX_RETRIES) {
              console.error(
                `[main] Rate limited on ${fileName} after ${MAX_RETRIES} attempts. Skipping.`
              );
              skipped429.push(fileName);
              break;
            }
            const wait = RATE_LIMIT_BACKOFF_MS[attempt - 1] ?? 300_000;
            console.warn(
              `[main] 429 on ${fileName} (attempt ${attempt}/${MAX_RETRIES}). ` +
                `Waiting ${Math.round(wait / 1000)}s before retry...`
            );
            await sleep(wait);
            continue;
          }

          console.error(
            `[main] Attempt ${attempt}/${MAX_RETRIES} failed for ${fileName}: ${e.message}`
          );
          if (attempt >= MAX_RETRIES) throw e;
          await sleep(10_000 * attempt);
        }
      }
    }

    if (skipped429.length > 0) {
      console.warn(
        `[main] ${skipped429.length} file(s) skipped due to SF rate limit: ${skipped429.join(", ")}`
      );
    }

    // Retention / auto-pruning is disabled. Files remain in the Shared Drive
    // until manually removed. To re-enable 90-day auto-prune, uncomment:
    // await pruneOldFiles(drive, config.DRIVE_FOLDER_ID, RETENTION_DAYS);

    if (savedFiles.length > 0) {
      await sendEmail({
        to: config.NOTIFY_EMAIL,
        from: config.NOTIFY_EMAIL,
        subject: "Salesforce backup completed",
        body: `The following files were saved to Google Drive:\n\n${savedFiles.join("\n")}`,
      });
    }

    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    console.log(
      `[main] Done. Saved ${savedFiles.length} file(s) in ${elapsed}s`
    );

    return {
      status: skipped429.length > 0 ? "partial" : "ok",
      savedFiles,
      skipped429,
      elapsed,
    };
  } catch (e) {
    console.error("[main] Fatal error:", e);
    try {
      await sendEmail({
        to: config.NOTIFY_EMAIL,
        from: config.NOTIFY_EMAIL,
        subject: "Salesforce backup FAILED",
        body: `The backup function failed:\n\n${e.stack ?? e.message ?? e}`,
      });
    } catch (notifyErr) {
      console.error("[main] Failed to send failure notification:", notifyErr);
    }
    throw e;
  }
}

/**
 * Health check — tests SF login, Drive access, and export paths.
 */
async function healthCheck() {
  const result = {
    status: "ok",
    timestamp: new Date().toISOString(),
    checks: {},
  };

  let config;
  try {
    config = await loadConfig();
    result.checks.secrets = { ok: true, loaded: 5 };
  } catch (e) {
    result.status = "error";
    result.checks.secrets = { ok: false, error: e.message };
    return result;
  }

  // 1. Salesforce SOAP login
  try {
    const { sessionId, orgId } = await soapLogin({
      username: config.SF_USERNAME,
      passwordWithToken: config.SF_PASSWORD_WITH_TOKEN,
    });
    result.checks.salesforce = {
      ok: true,
      orgId,
      sessionIdPrefix: sessionId.slice(0, 12) + "...",
    };
  } catch (e) {
    result.status = "error";
    result.checks.salesforce = { ok: false, error: e.message };
  }

  // 2. Drive folder access
  try {
    const drive = await getDriveClient();
    const folder = await drive.files.get({
      fileId: config.DRIVE_FOLDER_ID,
      fields: "id, name, mimeType, driveId",
      supportsAllDrives: true,
    });
    const list = await drive.files.list({
      q: `'${config.DRIVE_FOLDER_ID}' in parents and trashed = false`,
      fields: "files(id, name)",
      pageSize: 5,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    result.checks.drive = {
      ok: true,
      folderName: folder.data.name,
      folderId: folder.data.id,
      isSharedDrive: Boolean(folder.data.driveId),
      driveId: folder.data.driveId ?? null,
      sampleFileCount: list.data.files?.length ?? 0,
      sampleFiles: (list.data.files ?? []).map((f) => f.name),
    };
  } catch (e) {
    result.status = "error";
    result.checks.drive = { ok: false, error: e.message };
  }

  // 3. Export page paths
  if (result.checks.salesforce?.ok) {
    try {
      const { sessionId, orgId } = await soapLogin({
        username: config.SF_USERNAME,
        passwordWithToken: config.SF_PASSWORD_WITH_TOKEN,
      });
      const paths = await getExportPaths({
        sessionId,
        orgId,
        instanceUrl: config.SF_INSTANCE_URL,
      });
      result.checks.exportPaths = {
        ok: true,
        count: paths.length,
        firstPath: paths[0] ?? null,
      };
    } catch (e) {
      result.checks.exportPaths = {
        ok: false,
        error: e.message,
        note: "This may just mean the weekly export hasn't been generated yet.",
      };
    }
  }

  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ===== HTTP ENTRY POINTS =====
functions.http("salesforceBackup", async (req, res) => {
  const path = (req.path ?? "/").toLowerCase();
  const action = (req.query?.action ?? "").toLowerCase();

  try {
    if (path.includes("health") || action === "health") {
      const result = await healthCheck();
      res.status(result.status === "ok" ? 200 : 500).json(result);
      return;
    }

    if (path === "/" && !action) {
      res.status(200).json({
        status: "ok",
        message: "Salesforce backup function is alive",
        endpoints: {
          healthCheck: "GET /?action=health",
          runBackup: "POST /?action=run",
        },
      });
      return;
    }

    const result = await salesforceBackup();
    res.status(200).json(result);
  } catch (e) {
    res.status(500).json({ status: "error", error: e.message });
  }
});

functions.cloudEvent("salesforceBackupEvent", async () => {
  await salesforceBackup();
});
