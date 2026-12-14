import { after } from 'next/server';

/**
 * Ack Telegram immediately, then keep processing (ctx.reply still works).
 * `after()` throws outside a Next request (tests): fall back to awaiting.
 */
export function enqueueTelegramWork(
  work: () => Promise<void>,
  logLabel = 'Telegram webhook error:'
): void | Promise<void> {
  const run = () =>
    work().catch(() => {
      console.error(logLabel);
    });
  try {
    after(run);
  } catch {
    return run();
  }
}
