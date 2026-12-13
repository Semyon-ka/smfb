import {exact} from '../../customers/schema.js';
export type RequirementsInput = Readonly<{channel:string;date:string;timeMode:'interval'|'around'|'exact'|'asap'|null;
 timeFrom:string;timeTo:string;paymentCondition:'prepayment'|'partial'|'at_receipt'|'after_handover'|null;paymentExceptionConfirmed:boolean;
 photoReportRequested?:boolean}>;
export type DeliveryWindow = Pick<RequirementsInput,'date'|'timeFrom'|'timeTo'>;
export type ExactDeliveryTime = Pick<RequirementsInput,'date'|'timeFrom'>;
export type ExactDeliveryAgreement = ExactDeliveryTime & Readonly<{recipientVersion:number;requirementsVersion:number}>;
export type DeliveryInterval = DeliveryWindow & (Readonly<{kind:'configured';orderCount:number;warning:boolean}> | Readonly<{kind:'promised'}>);
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
const requirementsKeys=['channel','date','timeMode','timeFrom','timeTo','paymentCondition','paymentExceptionConfirmed'];
const photoRequirementsKeys=[...requirementsKeys,'photoReportRequested'];
// Storage accepts bounded unfinished input, not completeness or permission.
export function validRequirementsInput(v:unknown):v is RequirementsInput{
 return (exact(v,requirementsKeys)||exact(v,photoRequirementsKeys)&&typeof v.photoReportRequested==='boolean')&&
  text(v.channel,120)&&text(v.date,32)&&text(v.timeFrom,32)&&text(v.timeTo,32)&&
  [null,'interval','around','exact','asap'].includes(v.timeMode as string|null)&&
  [null,'prepayment','partial','at_receipt','after_handover'].includes(v.paymentCondition as string|null)&&typeof v.paymentExceptionConfirmed==='boolean';
}
function calendarDate(raw:string):boolean{
 if(!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(raw))return false;
 const [y,m,d]=raw.split('-').map(Number) as [number,number,number];
 const days=[31,y%4===0&&(y%100!==0||y%400===0)?29:28,31,30,31,30,31,31,30,31,30,31];
 return y>0&&m>=1&&m<=12&&d>=1&&d<=days[m-1]!;
}
const clock=(v:string)=>/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(v);
export function validExactDeliveryTime(value:unknown):value is ExactDeliveryTime{
 return exact(value,['date','timeFrom'])&&typeof value.date==='string'&&typeof value.timeFrom==='string'&&
  calendarDate(value.date)&&clock(value.timeFrom);
}
export function validExactDeliveryAgreement(value:unknown):value is ExactDeliveryAgreement{
 return exact(value,['date','timeFrom','recipientVersion','requirementsVersion'])&&validExactDeliveryTime({date:value.date,timeFrom:value.timeFrom})&&
  [value.recipientVersion,value.requirementsVersion].every(version=>typeof version==='number'&&Number.isSafeInteger(version)&&version>=2);
}
export function requestedExactDeliveryTime(input:RequirementsInput|null):ExactDeliveryTime|null{
 if(input?.timeMode!=='exact'||input.timeTo!=='')return null;
 const {date,timeFrom}=input;
 return validExactDeliveryTime({date,timeFrom})?{date,timeFrom}:null;
}
export function sameExactDeliveryTime(a:ExactDeliveryTime|null,b:ExactDeliveryTime|null):boolean{
 return a?.date===b?.date&&a?.timeFrom===b?.timeFrom;
}
export function requestedDeliveryWindow(input:RequirementsInput|null):DeliveryWindow|null{
 if(input?.timeMode!=='interval')return null;
 const {date,timeFrom,timeTo}=input;
 return calendarDate(date)&&clock(timeFrom)&&clock(timeTo)&&timeFrom<timeTo?{date,timeFrom,timeTo}:null;
}
export function validateRequirementsInput(v:RequirementsInput):string[]{
 const errors:string[]=[];
 if(!v.channel.trim())errors.push('requirements.channel');
 if(!calendarDate(v.date))errors.push('fulfilment.date');
 if(v.timeMode===null)errors.push('fulfilment.timeMode');
 else if(v.timeMode==='asap'){if(v.timeFrom!==''||v.timeTo!=='')errors.push('fulfilment.timeValues');}
 else{if(!clock(v.timeFrom))errors.push('fulfilment.timeFrom');
  if(v.timeMode==='interval'){if(!clock(v.timeTo))errors.push('fulfilment.timeTo');
   if(clock(v.timeFrom)&&clock(v.timeTo)&&v.timeFrom>=v.timeTo)errors.push('fulfilment.intervalOrder');}
  else if(v.timeTo!=='')errors.push('fulfilment.timeTo');}
 if(v.paymentCondition===null)errors.push('payment.condition');
 else if(v.paymentCondition!=='prepayment'&&!v.paymentExceptionConfirmed)errors.push('payment.exceptionConfirmation');
 return errors;
}
// Calendar admission and an applied price are server facts independent of the entered requirements.
export function pendingRequirementsChecks(v:RequirementsInput,deliveryIntervalVerified=false,exactTimePriceVerified=false):string[]{
 const pending:string[]=[];
 if(v.timeMode==='interval'&&!deliveryIntervalVerified)pending.push('fulfilment.configuredInterval');
 if(v.timeMode==='exact'&&!exactTimePriceVerified)pending.push('fulfilment.exactTimePrice');
 if(v.paymentCondition!==null&&v.paymentCondition!=='prepayment')pending.push('payment.operationAuthorization');
 return pending;
}
