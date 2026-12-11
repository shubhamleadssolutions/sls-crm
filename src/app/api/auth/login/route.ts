import { NextResponse } from 'next/server';
import { isTransientDbError, prisma, withDbRetry } from '@/lib/prisma';
import { comparePassword, createSessionToken } from '@/lib/auth';
import { detectDeviceInfo } from '@/lib/deviceDetector';

export async function POST(req: Request) {
  try {
    const { username, password } = await req.json();
    const deviceInfo = detectDeviceInfo(req);

    const rawUsername = (username || '').trim().replace(/^@+/, '').trim();
    const cleanUsername = rawUsername.toLowerCase();

    if (!cleanUsername || !password) {
      return NextResponse.json({ error: 'Username and password are required' }, { status: 400 });
    }

    // Find user strictly by username or internal email (100% case-insensitive lookup, auto-retried if DB just woke up)
    let user = await withDbRetry(async () => {
      let found = await prisma.user.findFirst({
        where: {
          OR: [
            { username: cleanUsername },
            { username: rawUsername },
            { username: { equals: cleanUsername, mode: 'insensitive' } },
            { username: { equals: rawUsername, mode: 'insensitive' } },
            { email: `${cleanUsername}@sls.internal` },
            { email: { equals: `${cleanUsername}@sls.internal`, mode: 'insensitive' } },
            { email: cleanUsername },
            { email: { equals: cleanUsername, mode: 'insensitive' } },
          ],
        },
      });

      // Fallback: If not found, raw SQL LOWER() match across users table
      if (!found) {
        const fallbackRows: any = await prisma.$queryRaw`
          SELECT * FROM "users"
          WHERE LOWER(username) = LOWER(${cleanUsername})
             OR LOWER(email) = LOWER(${cleanUsername})
             OR LOWER(email) = LOWER(${cleanUsername + '@sls.internal'})
          LIMIT 1
        `;
        if (fallbackRows && fallbackRows.length > 0) {
          found = fallbackRows[0];
        }
      }
      return found;
    });

    if (!user) {
      // Record failed attempt for security audit
      try {
        await prisma.loginRecord.create({
          data: {
            username: cleanUsername,
            name: 'Unknown User',
            role: 'GUEST',
            platform: deviceInfo.platform,
            device: deviceInfo.device,
            os: deviceInfo.os,
            browser: deviceInfo.browser,
            ipAddress: deviceInfo.ipAddress,
            userAgent: deviceInfo.userAgent,
            status: 'FAILED',
            failureReason: 'Username not found',
          },
        });
      } catch (logErr) {
        console.error('Failed to log failed login:', logErr);
      }
      return NextResponse.json({ error: 'Invalid username or password' }, { status: 401 });
    }

    if (!user.isActive) {
      try {
        await prisma.loginRecord.create({
          data: {
            userId: user.id,
            username: user.username,
            name: user.name,
            role: user.role,
            platform: deviceInfo.platform,
            device: deviceInfo.device,
            os: deviceInfo.os,
            browser: deviceInfo.browser,
            ipAddress: deviceInfo.ipAddress,
            userAgent: deviceInfo.userAgent,
            status: 'FAILED',
            failureReason: 'Account deactivated by Administrator',
          },
        });
      } catch (logErr) {
        console.error('Failed to log deactivated user attempt:', logErr);
      }
      return NextResponse.json({ error: 'Account is deactivated. Contact Administrator.' }, { status: 401 });
    }

    const isValid = await comparePassword(password, user.passwordHash);
    if (!isValid) {
      try {
        await prisma.loginRecord.create({
          data: {
            userId: user.id,
            username: user.username,
            name: user.name,
            role: user.role,
            platform: deviceInfo.platform,
            device: deviceInfo.device,
            os: deviceInfo.os,
            browser: deviceInfo.browser,
            ipAddress: deviceInfo.ipAddress,
            userAgent: deviceInfo.userAgent,
            status: 'FAILED',
            failureReason: 'Incorrect password entered',
          },
        });
      } catch (logErr) {
        console.error('Failed to log wrong password attempt:', logErr);
      }
      return NextResponse.json({ error: 'Invalid username or password' }, { status: 401 });
    }

    const token = await createSessionToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
    });

    // Record successful login record + audit log in parallel without letting logging errors block sign-in
    await Promise.allSettled([
      prisma.loginRecord.create({
        data: {
          userId: user.id,
          username: user.username,
          name: user.name,
          role: user.role,
          platform: deviceInfo.platform,
          device: deviceInfo.device,
          os: deviceInfo.os,
          browser: deviceInfo.browser,
          ipAddress: deviceInfo.ipAddress,
          userAgent: deviceInfo.userAgent,
          status: 'SUCCESS',
        },
      }),
      prisma.auditLog.create({
        data: {
          userId: user.id,
          action: 'USER_LOGIN',
          entityType: 'User',
          entityId: user.id,
          details: `${user.name} (${user.username}) logged in from ${deviceInfo.platform} (${deviceInfo.device}, ${deviceInfo.browser})`,
        },
      }),
    ]).catch((recordErr) => {
      console.error('Failed to record login audit:', recordErr);
    });

    const response = NextResponse.json({
      success: true,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        email: user.email,
        role: user.role,
        designation: user.designation,
      },
    });

    const forwardedProto = req.headers.get('x-forwarded-proto');
    const isHttps = forwardedProto
      ? forwardedProto.split(',')[0].trim() === 'https'
      : req.url.startsWith('https://');

    response.cookies.set('sls_token', token, {
      httpOnly: true,
      secure: isHttps,
      sameSite: 'lax',
      path: '/',
      maxAge: 7 * 24 * 60 * 60, // 7 days
    });

    return response;
  } catch (error: any) {
    console.error('Login error:', error);
    if (isTransientDbError(error)) {
      return NextResponse.json(
        { error: 'Database is still waking up after resume. Please wait a few seconds and try again.' },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
