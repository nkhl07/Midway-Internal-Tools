import { execSync } from "node:child_process";
import { testDatabaseUrl } from "./test-db-url";

/** Runs once before the whole suite: bring the test database up to the latest migration. */
export default function globalSetup() {
  const url = testDatabaseUrl();
  execSync("npx prisma migrate deploy", {
    stdio: "pipe",
    env: { ...process.env, DATABASE_URL: url },
  });
}
