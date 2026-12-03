import { NextResponse } from 'next/server';

/**
 * Direct browser uploads are disabled so size and image signatures are checked
 * by an authenticated server route before any Cloudinary upload occurs.
 */
export async function POST() {
  return NextResponse.json(
    { error: 'Direct uploads are unavailable. Use the authenticated image upload endpoint.' },
    { status: 410 },
  );
}
