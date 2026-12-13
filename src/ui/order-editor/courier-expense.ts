export type CourierExpense=Readonly<{version:number;amountMinor?:string|null}>;
export function readCourierExpenseEditContext(value:unknown):CourierExpense {
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('INVALID_COURIER_EXPENSE_CONTEXT');
 const row=value as Record<string,unknown>;
 if(Object.keys(row).join(',')!=='expectedVersion'||!Number.isSafeInteger(row.expectedVersion)||Number(row.expectedVersion)<0)throw Error('INVALID_COURIER_EXPENSE_CONTEXT');
 return Object.freeze({version:Number(row.expectedVersion)});
}
export function readCourierExpense(value:unknown):CourierExpense {
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('INVALID_COURIER_EXPENSE');
 const row=value as Record<string,unknown>,data=row.data;
 if(Object.keys(row).sort().join(',')!=='data,version'||!Number.isSafeInteger(row.version)||Number(row.version)<0||
  !data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).join(',')!=='amountMinor')throw Error('INVALID_COURIER_EXPENSE');
 const amount=(data as Record<string,unknown>).amountMinor;
 if(amount!==null&&(typeof amount!=='string'||!/^(0|[1-9][0-9]{0,18})$/.test(amount)||BigInt(amount)>9223372036854775807n))throw Error('INVALID_COURIER_EXPENSE');
 return Object.freeze({version:Number(row.version),amountMinor:amount as string|null});
}
export function courierMinor(value:string):string|null|undefined {
 if(value==='')return null;
 const match=/^(0|[1-9][0-9]{0,16})(?:[.,]([0-9]{1,2}))?$/.exec(value);
 if(!match)return undefined;
 const amount=BigInt(match[1]!)*100n+BigInt((match[2]??'').padEnd(2,'0'));
 return amount<=9223372036854775807n?String(amount):undefined;
}
