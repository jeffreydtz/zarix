import { describe, expect, it, vi } from 'vitest';
import { enqueueTelegramWork } from '@/lib/telegram/enqueue-work';

describe('enqueueTelegramWork', () => {
  it('awaits the work when after() is unavailable (tests)', async () => {
    const work = vi.fn().mockResolvedValue(undefined);
    await enqueueTelegramWork(work);
    expect(work).toHaveBeenCalledOnce();
  });

  it('acks without waiting when after() schedules the work', async () => {
    const scheduled: Array<() => unknown> = [];
    vi.resetModules();
    vi.doMock('next/server', async () => {
      const actual = await vi.importActual<typeof import('next/server')>('next/server');
      return {
        ...actual,
        after: (fn: () => unknown) => {
          scheduled.push(fn);
        },
      };
    });
    const { enqueueTelegramWork: enqueue } = await import('@/lib/telegram/enqueue-work');
    const work = vi.fn().mockResolvedValue(undefined);
    const result = enqueue(work);
    expect(work).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
    await scheduled[0]();
    expect(work).toHaveBeenCalledOnce();
    vi.doUnmock('next/server');
    vi.resetModules();
  });
});
