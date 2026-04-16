import { SecretManagerServiceClient } from "@google-cloud/secret-manager";

const PROJECT_ID = process.env.GCP_PROJECT_ID;
const USE_LOCAL_ENV = process.env.USE_LOCAL_ENV === "true";

let client;
const cache = new Map();

/**
 * Fetch a secret from Secret Manager — or from process.env when
 * USE_LOCAL_ENV=true (for local testing without GCP).
 *
 * Values are cached in memory for the lifetime of the function instance.
 */
export async function getSecret(name) {
  if (cache.has(name)) return cache.get(name);

  let value;

  if (USE_LOCAL_ENV) {
    value = process.env[name];
    if (!value) {
      throw new Error(
        `Local env var ${name} is not set. Check .env.local file.`
      );
    }
  } else {
    if (!PROJECT_ID) {
      throw new Error(
        "GCP_PROJECT_ID is not set. For local testing, set USE_LOCAL_ENV=true instead."
      );
    }
    if (!client) client = new SecretManagerServiceClient();

    const [version] = await client.accessSecretVersion({
      name: `projects/${PROJECT_ID}/secrets/${name}/versions/latest`,
    });

    value = version.payload?.data?.toString("utf8");
    if (!value) {
      throw new Error(`Secret ${name} is empty or missing in Secret Manager`);
    }
  }

  cache.set(name, value);
  return value;
}

/**
 * Fetch multiple secrets in parallel.
 */
export async function getSecrets(names) {
  const entries = await Promise.all(
    names.map(async (name) => [name, await getSecret(name)])
  );
  return Object.fromEntries(entries);
}
