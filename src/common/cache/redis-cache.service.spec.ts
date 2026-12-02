import { ConfigService } from '@nestjs/config';
import { CACHE_TTL, RedisCacheService } from './redis-cache.service';

describe('RedisCacheService', () => {
  let cacheService: RedisCacheService;

  beforeEach(() => {
    const mockConfig = {
      get: jest.fn((key: string) => {
        if (key === 'REDIS_TTL') return 600;
        return undefined;
      }),
    } as unknown as ConfigService;

    cacheService = new RedisCacheService(mockConfig);
  });

  afterEach(async () => {
    await cacheService.onModuleDestroy();
  });

  it('stores, retrieves, and caches via getOrSet using fallback memory cache', async () => {
    await cacheService.set('classes:school-1', [{ id: 'c1', name: 'Class 1' }], CACHE_TTL.LIST_SECONDS);
    const cached = await cacheService.get<any[]>('classes:school-1');
    expect(cached).toEqual([{ id: 'c1', name: 'Class 1' }]);

    const fetcher = jest.fn(async () => ({ schoolName: 'Springfield' }));
    const first = await cacheService.getOrSet('settings:school-1', fetcher, CACHE_TTL.SETTINGS_SECONDS);
    const second = await cacheService.getOrSet('settings:school-1', fetcher, CACHE_TTL.SETTINGS_SECONDS);

    expect(first).toEqual({ schoolName: 'Springfield' });
    expect(second).toEqual({ schoolName: 'Springfield' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('invalidates keys by prefix and flushes all entries', async () => {
    await cacheService.set('classes:school-1:p1', [1], 300);
    await cacheService.set('classes:school-1:p2', [2], 300);
    await cacheService.set('settings:school-2', { ok: true }, 300);

    await cacheService.delByPrefix('classes:school-1:');

    expect(await cacheService.get('classes:school-1:p1')).toBeNull();
    expect(await cacheService.get('classes:school-1:p2')).toBeNull();
    expect(await cacheService.get('settings:school-2')).toEqual({ ok: true });

    const flushed = await cacheService.flushAll();
    expect(flushed.clearedKeys).toBeGreaterThanOrEqual(1);
    expect(await cacheService.get('settings:school-2')).toBeNull();
  });
});
