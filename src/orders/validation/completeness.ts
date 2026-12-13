import {validateRecipientBlock} from './recipient.js';
import type {RecipientInput,RecipientResolved,RecipientPhoneStatus} from './recipient.js';
import {validateRequirementsInput,pendingRequirementsChecks} from './requirements.js';
import type {RequirementsInput} from './requirements.js';

export type OrderCompletenessInput=Readonly<{orderVersion:number;stage:string;
 customer:Readonly<{named:boolean;contactUsable:boolean}>|null;
 recipient:Readonly<{input:RecipientInput;resolved:RecipientResolved}>|null;
 recipientPhoneStatus?:RecipientPhoneStatus|undefined;
 requirements:RequirementsInput|null;deliveryIntervalVerified?:boolean;exactTimePriceVerified?:boolean;
 priceApplied:boolean;priceDeliveryCompatible:boolean}>;

// Actual requirements GET supplies these facts from one live server transaction.
// Browser reuse is validation/presentation only, never authority for a business command.
export function orderCompleteness(v:OrderCompletenessInput){
 const keys:string[]=[];
 if(v.stage!=='draft')keys.push('order.stage');
 if(v.customer===null)keys.push('customer.selection');
 else{if(!v.customer.named)keys.push('customer.name');if(!v.customer.contactUsable)keys.push('customer.contact');}
 const recipient=v.recipient;
 keys.push(...(recipient?validateRecipientBlock(recipient.input,recipient.resolved,v.customer?.contactUsable===true,v.recipientPhoneStatus):['recipient.choice','recipient.name','fulfilment.mode']));
 keys.push(...(v.requirements?validateRequirementsInput(v.requirements):['requirements.channel','fulfilment.date','fulfilment.timeMode','payment.condition']));
 if(!v.priceApplied)keys.push('items.appliedPrice');
 const pending=v.requirements?pendingRequirementsChecks(v.requirements,v.deliveryIntervalVerified,v.exactTimePriceVerified):[];
 // This is supplied by the actual applied price and current saved recipient, never a browser claim.
 if(v.priceApplied&&!v.priceDeliveryCompatible)pending.push(recipient?.input.fulfilment==='pickup'?'items.pickupDeliveryStatus':'items.deliveryStatus');
 const errors=[...new Set(keys)].map(code=>({section:code.split('.')[0]!,field:code.split('.')[1]!,code}));
 const pendingChecks=[...new Set(pending)],dataComplete=errors.length===0;
 const sections=['order','customer','recipient','requirements','fulfilment','payment','items'].map(section=>({section,
  state:errors.some(e=>e.section===section)?'incomplete':pendingChecks.some(p=>p.startsWith(section+'.'))?'pending':'complete'}));
 return {orderVersion:v.orderVersion,dataComplete,checksComplete:dataComplete&&pendingChecks.length===0,
  errors,sections,pendingChecks,canFinalize:false as const};
}
