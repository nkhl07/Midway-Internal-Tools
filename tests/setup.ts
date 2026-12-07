import { testDatabaseUrl } from "./test-db-url";

// Runs before each test file's imports: point the app's Prisma client at the test database.
process.env.DATABASE_URL_ORIGINAL = process.env.DATABASE_URL;
process.env.DATABASE_URL = testDatabaseUrl();
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL ?? "error";
process.env.APOLLO_MODE = "mock";
