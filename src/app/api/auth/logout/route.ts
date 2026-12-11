import { NextResponse } from 'next/server';

export async function POST(req: Request) {
  const response = NextResponse.json({ success: true, message: 'Logged out successfully' });
  const forwardedProto = req.headers.get('x-forwarded-proto');
  const isHttps = forwardedProto
    ? forwardedProto.split(',')[0].trim() === 'https'
    : req.url.startsWith('https://');
  
  // Clear the sls_token cookie across the whole domain/root path
  response.cookies.set('sls_token', '', {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
    expires: new Date(0),
  });

  return response;
}

export async function GET(req: Request) {
  return POST(req);
}
