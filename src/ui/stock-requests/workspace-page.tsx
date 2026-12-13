import { useState } from 'react';
import type { ComponentProps } from 'react';
import { Button } from '../components/controls.js';
import { StockReadPage } from '../stock/page.js';
import { StockCatalogPage } from '../stock/catalog-page.js';
import type { StockReadSession } from '../stock/session.js';
import { StockNoticePage } from '../stock/notice-page.js';
import type { StockNoticeSession } from '../stock/notice-session.js';
import { StockRequestPage } from './page.js';
import { StockSourceView } from './source-view.js';
import type { StockSourceSession } from './source-session.js';
import type { StockSourceLinkSession } from './source-link-session.js';
import type { StockSourceLinkCommandSession } from './source-link-command-session.js';
import { PrivateStockView } from './private-view.js';
import { ReceiptPage } from '../receipt-editor/page.js';
import type { ReceiptSession } from '../receipt-editor/session.js';
import { LotPricesPage } from '../lot-prices/page.js';
import type { LotPriceSession } from '../lot-prices/session.js';
import { ReceiptProgressPage } from '../receipt-progress/page.js';
import type { ReceiptProgressSession } from '../receipt-progress/session.js';
import type { StockPrivateLotSession } from './private-discovery-session.js';
import type { StockPrivateHoldSession } from './private-session.js';
import type { StockPrivateHoldCommandSession } from './private-command-session.js';
import { IncomingTransferPage } from '../stock-transfers/page.js';
import type { IncomingTransferSession } from '../stock-transfers/session.js';
import './source.css';

// Owners retain their state across sections. The mounted view decides whether to refresh it.
export function StockWorkspacePage({ notices = null, stockRead = null, receipts = null, prices = null, receiptProgress = null, incomingTransfers = null, sources = null, sourceLinks = null, sourceLinkCommands = null, privateLots = null, privateHolds = null, privateHoldCommands = null, ...requests }: ComponentProps<typeof StockRequestPage> & {
  notices?: StockNoticeSession['actions'] | null;
  stockRead?: StockReadSession['actions'] | null;
  receipts?: ReceiptSession['actions'] | null;
  prices?: LotPriceSession['actions'] | null;
  receiptProgress?: ReceiptProgressSession['actions'] | null;
  incomingTransfers?: IncomingTransferSession | null;
  sources?: StockSourceSession['actions'] | null;
  sourceLinks?: StockSourceLinkSession['actions'] | null;
  sourceLinkCommands?: StockSourceLinkCommandSession['actions'] | null;
  privateLots?: StockPrivateLotSession['actions'] | null;
  privateHolds?: StockPrivateHoldSession['actions'] | null;
  privateHoldCommands?: StockPrivateHoldCommandSession['actions'] | null;
}) {
  const [section, setSection] = useState<'requests' | 'sources' | 'private' | 'receipts' | 'prices' | 'sheets' | 'transfers' | 'balances' | 'notices' | 'catalog'>('requests');
  const catalog = stockRead?.catalog;
  const privateRead = !!privateLots && !!privateHolds;
  const current = section === 'catalog' && !catalog || section === 'notices' && !notices || section === 'balances' && !stockRead || section === 'sources' && !sources || section === 'private' && !privateRead || section === 'receipts' && !receipts || section === 'prices' && !prices || section === 'sheets' && !receiptProgress || section === 'transfers' && !incomingTransfers ? 'requests' : section;
  return <>
    {(notices || stockRead || sources || privateRead || receipts || prices || receiptProgress || incomingTransfers) && <nav className="stock-workspace-sections" aria-label="Разделы учёта">
      <Button tone="quiet" aria-current={current === 'requests' ? 'page' : undefined} onClick={() => setSection('requests')}>Заявки</Button>
      {notices && <Button tone="quiet" aria-current={current === 'notices' ? 'page' : undefined} onClick={() => setSection('notices')}>Уведомления</Button>}
      {stockRead && <Button tone="quiet" aria-current={current === 'balances' ? 'page' : undefined} onClick={() => setSection('balances')}>Остатки</Button>}
      {receipts && <Button tone="quiet" aria-current={current === 'receipts' ? 'page' : undefined} onClick={() => setSection('receipts')}>Приёмка товара</Button>}
      {receiptProgress && <Button tone="quiet" aria-current={current === 'sheets' ? 'page' : undefined} onClick={() => setSection('sheets')}>Ведомости</Button>}
      {incomingTransfers && <Button tone="quiet" aria-current={current === 'transfers' ? 'page' : undefined} onClick={() => setSection('transfers')}>Перемещения</Button>}
      {prices && <Button tone="quiet" aria-current={current === 'prices' ? 'page' : undefined} onClick={() => setSection('prices')}>Цены партий</Button>}
      {catalog && <Button tone="quiet" aria-current={current === 'catalog' ? 'page' : undefined} onClick={() => setSection('catalog')}>Каталог букетов</Button>}
      {sources && <Button tone="quiet" aria-current={current === 'sources' ? 'page' : undefined} onClick={() => setSection('sources')}>Наличие</Button>}
      {privateRead && <Button tone="quiet" aria-current={current === 'private' ? 'page' : undefined} onClick={() => setSection('private')}>Запас администратора</Button>}
    </nav>}
    {current === 'requests' && <StockRequestPage {...requests}/>}
    {current === 'notices' && notices && <StockNoticePage session={notices}/>}
    {current === 'balances' && stockRead && <StockReadPage session={stockRead}/>}
    {current === 'catalog' && catalog && <StockCatalogPage session={catalog}/>}
    {current === 'receipts' && receipts && <ReceiptPage session={receipts}/>}
    {current === 'prices' && prices && <LotPricesPage session={prices}/>}
    {current === 'sheets' && receiptProgress && <ReceiptProgressPage session={receiptProgress}/>}
    {current === 'transfers' && incomingTransfers && <IncomingTransferPage session={incomingTransfers}/> }
    {sources && <StockSourceView active={current === 'sources'} sources={sources} sourceLinks={sourceLinks} sourceLinkCommands={sourceLinkCommands} catalog={requests.session}/>}
    {privateLots && privateHolds && <PrivateStockView active={current === 'private'} lots={privateLots} holds={privateHolds} commands={privateHoldCommands}/>}
  </>;
}
