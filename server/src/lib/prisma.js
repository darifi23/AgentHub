// Load server/.env when present (Node >= 20.12) so DATABASE_URL /
// ENCRYPTION_KEY from the documented setup actually take effect.
try { process.loadEnvFile(new URL('../../.env', import.meta.url)); } catch { /* no .env file */ }
import { PrismaClient } from '@prisma/client';
export const prisma = globalThis.__agenthubPrisma ?? new PrismaClient();
if (process.env.NODE_ENV !== 'production') globalThis.__agenthubPrisma = prisma;
