/**
 * Logos locales para los tickers fijos de Mercados.
 * Viven en /public/market-logos para pasar CSP img-src 'self' sin CDNs.
 */
const BUNDLED: Record<string, string> = {
  BTC: '/market-logos/btc.svg',
  ETH: '/market-logos/eth.svg',
  USDT: '/market-logos/usdt.svg',
  USDC: '/market-logos/usdc.svg',
  BNB: '/market-logos/bnb.svg',
  AAPL: '/market-logos/aapl.png',
  NVDA: '/market-logos/nvda.png',
  MSFT: '/market-logos/msft.png',
  AMZN: '/market-logos/amzn.png',
  GOOGL: '/market-logos/googl.png',
  GOOG: '/market-logos/googl.png',
  GGAL: '/market-logos/ggal.png',
  YPFD: '/market-logos/ypfd.png',
  YPF: '/market-logos/ypfd.png',
  PAMP: '/market-logos/pamp.png',
  BMA: '/market-logos/bma.png',
  TXAR: '/market-logos/txar.png',
};

export function bundledMarketLogoSrc(symbol: string | null | undefined): string | null {
  if (!symbol) return null;
  const key = symbol.trim().toUpperCase().replace(/\.BA$/i, '').replace(/^\^/, '');
  return BUNDLED[key] ?? null;
}
