import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bundledMarketLogoSrc } from '@/lib/market-data/bundled-logos';

const TICKERS = [
  'BTC', 'USDT', 'ETH', 'USDC', 'BNB',
  'AAPL', 'NVDA', 'MSFT', 'AMZN', 'GOOGL',
  'GGAL', 'YPFD', 'PAMP', 'BMA', 'TXAR',
] as const;

describe('bundled market logos', () => {
  it('maps the Mercados tickers to local public files that exist', () => {
    for (const ticker of TICKERS) {
      const src = bundledMarketLogoSrc(ticker);
      expect(src, ticker).toMatch(/^\/market-logos\//);
      expect(existsSync(`public${src}`), src ?? ticker).toBe(true);
    }
    expect(bundledMarketLogoSrc('GGAL.BA')).toBe('/market-logos/ggal.png');
    expect(bundledMarketLogoSrc('YPF')).toBe('/market-logos/ypfd.png');
    expect(bundledMarketLogoSrc('^IXIC')).toBeNull();
    expect(bundledMarketLogoSrc(null)).toBeNull();
  });

  it('does not load remote CoinGecko/Yahoo images in Mercados (CSP img-src self)', () => {
    const widget = readFileSync('components/investments/MarketDataWidget.tsx', 'utf8');
    expect(widget).toContain('bundledMarketLogoSrc');
    expect(widget).toContain('onError');
    expect(widget).toContain('Última actualización');
    expect(widget).not.toContain('Respuesta API');
    expect(widget).not.toMatch(/coin\.image/);
    expect(widget).not.toMatch(/stock\.logoUrl/);
    expect(widget).not.toMatch(/from 'next\/image'/);
  });
});
