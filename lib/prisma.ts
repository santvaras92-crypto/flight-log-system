import { PrismaClient } from "@prisma/client";
import { invalidateDashboardCache } from "./dashboard-cache";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createClient() {
  const client = new PrismaClient();
  // Any write invalidates the admin dashboard cache (lib/dashboard-cache.ts),
  // so cached data is never shown after a change.
  const WRITE_ACTIONS = new Set([
    "create", "createMany", "createManyAndReturn", "update", "updateMany",
    "upsert", "delete", "deleteMany", "executeRaw", "executeRawUnsafe",
  ]);
  // Tables the dashboard never reads. AppCache in particular is written by the
  // indicator APIs the dashboard calls on every load (Brent, CPI…).
  const IGNORED_MODELS = new Set(["AppCache", "DeviceToken", "Session", "VerificationToken"]);
  client.$use(async (params, next) => {
    const result = await next(params);
    if (WRITE_ACTIONS.has(params.action) && !(params.model && IGNORED_MODELS.has(params.model))) {
      invalidateDashboardCache();
    }
    return result;
  });
  return client;
}

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

/** Build verification marker - ensures this file is included in Railway snapshot */
export const PRISMA_MODULE_VERSION = '2026.12.17';
