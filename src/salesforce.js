const SF_API_VERSION = process.env.SF_API_VERSION || "63.0";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Log into Salesforce via the SOAP API. Returns the session ID and org ID,
 * which are needed as cookies for the internal export download URLs.
 */
export async function soapLogin({ username, passwordWithToken }) {
  const body = `<?xml version="1.0" encoding="utf-8"?>
<env:Envelope xmlns:xsd="http://www.w3.org/2001/XMLSchema"
    xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:env="http://schemas.xmlsoap.org/soap/envelope/">
  <env:Body>
    <n1:login xmlns:n1="urn:partner.soap.sforce.com">
      <n1:username>${escapeXml(username)}</n1:username>
      <n1:password>${escapeXml(passwordWithToken)}</n1:password>
    </n1:login>
  </env:Body>
</env:Envelope>`;

  const res = await fetch(
    `https://login.salesforce.com/services/Soap/u/${SF_API_VERSION}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=UTF-8",
        "SOAPAction": "login",
      },
      body,
    }
  );

  const text = await res.text();

  if (!res.ok) {
    throw new Error(`SOAP login failed (HTTP ${res.status}): ${text}`);
  }

  const sessionId = text.match(/<sessionId>([^<]+)<\/sessionId>/)?.[1];
  const orgId = text.match(/<organizationId>([^<]+)<\/organizationId>/)?.[1];

  if (!sessionId || !orgId) {
    throw new Error("Could not parse sessionId or orgId from SOAP response");
  }

  console.log("[salesforce] Login successful, orgId:", orgId);
  return { sessionId, orgId };
}

/**
 * Fetch the Data Export setup page HTML and extract download links.
 * The export links are in the form: /servlet/servlet.OrgExport?fileName=...&id=...
 */
export async function getExportPaths({ sessionId, orgId, instanceUrl }) {
  const url = `${instanceUrl}/ui/setup/export/DataExportPage/d?setupid=DataManagementExport`;

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Cookie: `oid=${orgId}; sid=${sessionId}`,
      "User-Agent": USER_AGENT,
    },
    redirect: "follow",
  });

  if (!res.ok) {
    const snippet = (await res.text()).slice(0, 500);
    throw new Error(
      `Failed to fetch export page: HTTP ${res.status}\n${snippet}`
    );
  }

  const html = await res.text();
  const regex = /href="(\/servlet\/servlet\.OrgExport\?[^"]+)"/g;
  const paths = [];
  let match;
  while ((match = regex.exec(html)) !== null) {
    paths.push(match[1].replace(/&amp;/g, "&"));
  }

  if (paths.length === 0) {
    throw new Error(
      "No export links found on the export page. The weekly export may not be ready yet."
    );
  }

  console.log(`[salesforce] Found ${paths.length} export path(s)`);
  return paths;
}

/**
 * Error raised when Salesforce returns HTTP 429 on the OrgExport servlet.
 * Treated separately from generic download errors so the caller can apply
 * longer backoff before retrying.
 */
export class SalesforceRateLimitError extends Error {
  constructor(path) {
    super(
      `Salesforce rate limit (HTTP 429) on ${path}. ` +
        `SF limits download attempts per export file. Long backoff required.`
    );
    this.name = "SalesforceRateLimitError";
    this.status = 429;
  }
}

/**
 * Start a streaming download of a Salesforce export file. Returns the
 * response object so the caller can pipe response.body directly into a
 * Drive resumable upload without buffering the full file.
 */
export async function startExportDownload({
  path,
  sessionId,
  orgId,
  instanceUrl,
}) {
  const url = `${instanceUrl}${path}`;
  console.log(`[salesforce] Starting download: ${url}`);

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Cookie: `oid=${orgId}; sid=${sessionId}`,
      "User-Agent": USER_AGENT,
    },
    redirect: "follow",
  });

  if (res.status === 429) {
    throw new SalesforceRateLimitError(path);
  }

  if (!res.ok) {
    const snippet = (await res.text()).slice(0, 500);
    throw new Error(
      `Download failed for ${path}: HTTP ${res.status}\n${snippet}`
    );
  }

  return res;
}

/**
 * Extract a filename from a Salesforce export path.
 */
export function filenameFromPath(path) {
  const match = path.match(/fileName=([^&]+)/);
  return match ? decodeURIComponent(match[1]) : "export.zip";
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
