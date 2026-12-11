import { NextResponse } from 'next/server';
import { getSessionUserWithStatus } from '@/lib/auth';

export async function GET() {
  try {
    const { user, dbError } = await getSessionUserWithStatus();
    if (dbError) {
      // Do NOT clear valid auth cookie if Supabase is momentarily waking up
      return NextResponse.json(
        { user: null, error: 'Database is reconnecting. Please retry.' },
        { status: 503 }
      );
    }
    if (!user) {
      const res = NextResponse.json({ user: null }, { status: 401 });
      res.cookies.set('sls_token', '', { path: '/', maxAge: 0 });
      return res;
    }
    return NextResponse.json({ user });
  } catch (error) {
    return NextResponse.json({ user: null, error: 'Session verification temporarily unavailable' }, { status: 500 });
  }
}
