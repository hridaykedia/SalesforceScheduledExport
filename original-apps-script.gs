// ===== CONFIG =====
// NOTE: This is the reference Apps Script version. Credentials should be moved to Secret Manager.
const USERNAME = 'YOUR_SF_USERNAME';
const PASSWORD = 'YOUR_SF_PASSWORD_PLUS_TOKEN'; // password + security token concatenated
const SF_INSTANCE = 'https://yourorg.my.salesforce.com';
const DRIVE_FOLDER_ID = 'YOUR_DRIVE_FOLDER_ID';
const RETENTION_DAYS = 90;
const NOTIFY_EMAIL = 'your-email@example.com';

// ===== SOAP LOGIN =====
function soapLogin() {
  const res = UrlFetchApp.fetch('https://login.salesforce.com/services/Soap/u/63.0', {
    method: 'post',
    contentType: 'text/xml; charset=UTF-8',
    headers: { 'SOAPAction': 'login' },
    payload: `<?xml version="1.0" encoding="utf-8"?>
<env:Envelope xmlns:xsd="http://www.w3.org/2001/XMLSchema"
    xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:env="http://schemas.xmlsoap.org/soap/envelope/">
  <env:Body>
    <n1:login xmlns:n1="urn:partner.soap.sforce.com">
      <n1:username>${USERNAME}</n1:username>
      <n1:password>${PASSWORD}</n1:password>
    </n1:login>
  </env:Body>
</env:Envelope>`,
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) {
    throw new Error('SOAP login failed: ' + res.getContentText());
  }

  const body = res.getContentText();
  const sessionId = body.match(/<sessionId>([^<]+)<\/sessionId>/)?.[1];
  const orgId     = body.match(/<organizationId>([^<]+)<\/organizationId>/)?.[1];

  if (!sessionId || !orgId) throw new Error('Could not parse sessionId or orgId from SOAP response');

  Logger.log('sessionId: ' + sessionId);
  Logger.log('orgId: ' + orgId);

  return { sessionId, orgId };
}

// ===== GET EXPORT PATHS =====
function getExportPaths(sessionId, orgId) {
  const url = `${SF_INSTANCE}/ui/setup/export/DataExportPage/d?setupid=DataManagementExport`;

  const res = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: {
      'Cookie': `oid=${orgId}; sid=${sessionId}`,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    },
    muteHttpExceptions: true,
    followRedirects: true
  });

  if (res.getResponseCode() !== 200) {
    throw new Error('Failed to fetch export page: HTTP ' + res.getResponseCode() + '\n' + res.getContentText());
  }

  const html = res.getContentText();

  // Capture full href including &id= parameter
  const regex = /href="(\/servlet\/servlet\.OrgExport\?[^"]+)"/g;
  const paths = [];
  let match;
  while ((match = regex.exec(html)) !== null) {
    const path = match[1].replace(/&amp;/g, '&'); // unescape HTML entities
    paths.push(path);
  }

  if (!paths.length) {
    Logger.log('Full HTML (for debugging): ' + html);
    throw new Error('No export links found on the export page. Export may not be ready yet.');
  }

  Logger.log('Paths found: ' + paths.join(', '));
  return paths;
}

// ===== DOWNLOAD AND SAVE =====
function downloadAndSave(sessionId, orgId, path, folder) {
  const url = `${SF_INSTANCE}${path}`;

  // Extract filename from path for local naming
  const fileMatch = path.match(/fileName=([^&]+)/);
  const fileName = fileMatch ? fileMatch[1] : 'export.zip';
  const localName = `salesforce-${Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd')}-${fileName}`;

  const existing = folder.getFilesByName(localName);
  if (existing.hasNext()) {
    Logger.log(`Skipping ${localName} — already exists.`);
    return null;
  }

  Logger.log(`Fetching URL: ${url}`);

  const res = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: {
      'Cookie': `oid=${orgId}; sid=${sessionId}`,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    },
    muteHttpExceptions: true,
    followRedirects: true
  });

  Logger.log(`Response code: ${res.getResponseCode()}`);

  if (res.getResponseCode() !== 200) {
    Logger.log(`Response snippet: ${res.getContentText().substring(0, 500)}`);
    throw new Error(`Download failed for ${fileName}: HTTP ${res.getResponseCode()}`);
  }

  const blob = res.getBlob().setName(localName);
  folder.createFile(blob);
  Logger.log(`Saved: ${localName}`);
  return localName;
}

// ===== PRUNE OLD FILES =====
function pruneOldFiles(folder) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);
  const files = folder.getFiles();
  while (files.hasNext()) {
    const file = files.next();
    if (file.getDateCreated() < cutoff) {
      Logger.log(`Pruning: ${file.getName()}`);
      file.setTrashed(true);
    }
  }
}

// ===== EMAIL =====
function notifySuccess(savedFiles) {
  if (!savedFiles.length) return;
  GmailApp.sendEmail(
    NOTIFY_EMAIL,
    'Salesforce backup completed',
    `The following files were saved to Google Drive:\n\n${savedFiles.join('\n')}`
  );
}

function notifyFailure(error) {
  GmailApp.sendEmail(
    NOTIFY_EMAIL,
    'Salesforce backup FAILED',
    `The Salesforce backup script failed:\n\n${error}`
  );
}

// ===== MAIN =====
function runSalesforceBackup() {
  try {
    const { sessionId, orgId } = soapLogin();
    const paths = getExportPaths(sessionId, orgId);
    const folder = DriveApp.getFolderById(DRIVE_FOLDER_ID);
    const savedFiles = [];

    for (const path of paths) {
      let retries = 0;
      while (retries < 5) {
        try {
          const saved = downloadAndSave(sessionId, orgId, path, folder);
          if (saved) savedFiles.push(saved);
          break;
        } catch (e) {
          retries++;
          Logger.log(`Retry ${retries}/5 for ${path}: ${e}`);
          if (retries === 5) throw e;
          Utilities.sleep(5000 * retries);
        }
      }
    }

    pruneOldFiles(folder);
    notifySuccess(savedFiles);
    Logger.log('Done!');

  } catch (e) {
    Logger.log('Fatal error: ' + e);
    notifyFailure(e.toString());
  }
}
