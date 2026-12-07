import "dotenv/config";

/**
 * The database the tests may wipe. It must be set explicitly and must look like
 * a test database, so a misconfigured run can never truncate real data.
 */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is not set. See .env.example.");
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!/test/i.test(dbName)) {
    throw new Error(`Refusing to run tests against "${dbName}": the database name must contain "test".`);
  }
  if (url === process.env.DATABASE_URL_ORIGINAL) {
    throw new Error("TEST_DATABASE_URL must not be the same as DATABASE_URL.");
  }
  return url;
}
