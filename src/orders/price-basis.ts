export type OrderPriceBasis = 'first_resolution' | 'reprice';

export type PublishedOrderPrice = Readonly<{
  priceBasisRevision?:number;
  priceRevision?:number;
  priceBasisKind?:OrderPriceBasis;
  goodsPriceRevision?:number;
  deliveryPriceRevision?:number;
}>;

export const publishedOrderPriceKeys=['priceBasisRevision','priceRevision','priceBasisKind','goodsPriceRevision','deliveryPriceRevision'] as const;

const positiveRevision=(value:unknown):value is number=>
  typeof value==='number'&&Number.isSafeInteger(value)&&value>0;

export function validOrderPriceBasis(value: Record<string, unknown>): boolean {
  const {priceBasisRevision,priceRevision,priceBasisKind,goodsPriceRevision,deliveryPriceRevision}=value;
  if (priceBasisRevision === undefined || priceBasisRevision === 0) {
    return publishedOrderPriceKeys.slice(1).every(key=>!Object.hasOwn(value,key))&&
      (!Object.hasOwn(value,'priceBasisRevision')||priceBasisRevision===0);
  }
  if(!positiveRevision(priceBasisRevision)||
    Object.hasOwn(value,'goodsPriceRevision')&&!positiveRevision(goodsPriceRevision)||
    Object.hasOwn(value,'deliveryPriceRevision')&&!positiveRevision(deliveryPriceRevision)||
    Math.max(positiveRevision(goodsPriceRevision)?goodsPriceRevision:0,
      positiveRevision(deliveryPriceRevision)?deliveryPriceRevision:0)!==priceBasisRevision)return false;
  return priceBasisKind==='first_resolution'
    ? goodsPriceRevision===undefined&&deliveryPriceRevision===priceBasisRevision&&!Object.hasOwn(value,'priceRevision')
    : priceBasisKind==='reprice'&&priceRevision===priceBasisRevision;
}
