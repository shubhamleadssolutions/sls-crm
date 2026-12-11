import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

// Use Supabase Transaction Pooler (port 6543) with pgbouncer, bounded connection limit,
// and generous connect/pool timeouts to survive Supabase cold starts / post-pause wakeups.
const rawDbUrl =
  process.env.DATABASE_URL ||
  'postgresql://postgres.fjdxhkaqnvvaownnjgkx:Shubham3569@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres?pgbouncer=true&connection_limit=5&connect_timeout=30&pool_timeout=30';

function normalizeDatabaseUrl(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    if (parsed.hostname.includes('pooler.supabase.com') && parsed.port === '5432') {
      parsed.port = '6543';
    }
    if (parsed.port === '6543' && !parsed.searchParams.has('pgbouncer')) {
      parsed.searchParams.set('pgbouncer', 'true');
    }
    if (!parsed.searchParams.has('connection_limit')) {
      parsed.searchParams.set('connection_limit', '5');
    }
    if (!parsed.searchParams.has('connect_timeout')) {
      parsed.searchParams.set('connect_timeout', '30');
    }
    if (!parsed.searchParams.has('pool_timeout')) {
      parsed.searchParams.set('pool_timeout', '30');
    }
    return parsed.toString();
  } catch {
    return urlStr;
  }
}

const normalizedDbUrl = normalizeDatabaseUrl(rawDbUrl);

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    datasources: {
      db: {
        url: normalizedDbUrl,
      },
    },
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
  });

// Always retain singleton instance in all environments to prevent connection pool exhaustion
globalForPrisma.prisma = prisma;

export function isTransientDbError(error: any): boolean {
  const code = error?.code || '';
  const name = error?.name || '';
  const msg = String(error?.message || '');
  return (
    code === 'P1001' ||
    code === 'P1017' ||
    code === 'P2024' ||
    name === 'PrismaClientInitializationError' ||
    msg.includes("Can't reach database server") ||
    msg.includes('Server has closed the connection') ||
    msg.includes('Connection terminated') ||
    msg.includes('Timed out fetching a new connection')
  );
}

/**
 * Retries a Prisma operation when Supabase / PgBouncer drops stale sockets or is waking up.
 */
export async function withDbRetry<T>(operation: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error: any) {
      lastError = error;
      if (!isTransientDbError(error) || attempt === maxRetries) {
        throw error;
      }
      // Reset stale pool connections before retrying
      await prisma.$disconnect().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      await prisma.$connect().catch(() => {});
    }
  }
  throw lastError;
}
