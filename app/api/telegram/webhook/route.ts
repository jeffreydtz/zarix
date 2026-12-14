import { NextRequest, NextResponse } from 'next/server';
import { handleTelegramUpdate } from '@/lib/telegram/bot';
import { enqueueTelegramWork } from '@/lib/telegram/enqueue-work';
import { verifyConfiguredSecret } from '@/lib/telegram/webhook-auth';

export const dynamic = 'force-dynamic';
// Photo/voice: 25s per model attempt + fallback, plus Telegram download.
// Hobby max is 60s. We ack Telegram immediately and finish in waitUntil/after.
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const secret = req.headers.get('x-telegram-bot-api-secret-token');

  if (!verifyConfiguredSecret(secret, process.env.TELEGRAM_WEBHOOK_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // 200 before Gemini so Telegram does not retry. Work continues via after().
  const update = await req.json();
  await enqueueTelegramWork(() => handleTelegramUpdate(update));
  return NextResponse.json({ ok: true });
}
