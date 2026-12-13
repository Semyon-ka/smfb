import type {Database} from 'better-sqlite3';
import {CommandError} from '../../platform/commands.js';
import type {CommandContext} from '../../platform/commands.js';
import {validRequirementsInput} from './requirements.js';
import type {ExactDeliveryAgreement,RequirementsInput} from './requirements.js';
import type {RecipientInput} from './recipient.js';

export function hasKnownDeliveryAddress(input?:RecipientInput):boolean{
 return input?.fulfilment==='delivery'&&!input.addressToConfirm&&input.address.trim().length>0;
}

// Recipient revisions keep the address used for a quote, including after a later edit restores it.
export function deliveryAddressUnchangedSince(db:Database,ctx:CommandContext,id:string,quotedVersion:number,
 currentVersion:number,input:RecipientInput|undefined):boolean{
 if(!input||!hasKnownDeliveryAddress(input))return false;
 return !!db.prepare(`WITH quoted AS (
  SELECT input FROM order_recipient_revisions
  WHERE tenant_id=@tenant AND location_id=@location AND order_id=@id AND version<=@quoted
  ORDER BY version DESC LIMIT 1
 )
 SELECT 1 FROM quoted
 WHERE json_extract(input,'$.fulfilment')='delivery' AND json_extract(input,'$.addressToConfirm')=0
  AND json_extract(input,'$.address')=@address AND NOT EXISTS (
   SELECT 1 FROM order_recipient_revisions
   WHERE tenant_id=@tenant AND location_id=@location AND order_id=@id AND version>@quoted AND version<=@current
    AND (json_extract(input,'$.fulfilment') IS NOT 'delivery' OR json_extract(input,'$.addressToConfirm') IS NOT 0
     OR json_extract(input,'$.address') IS NOT @address)
  )`).get({tenant:ctx.tenantId,location:ctx.locationId,id,quoted:quotedVersion,current:currentVersion,address:input.address});
}

// Callers authorize access to the order before reading its draft or finalized requirements.
export function readRequirementsRevision(db:Database,ctx:CommandContext,id:string):{version:number;input:RequirementsInput}|null{
 const row=db.prepare<[string,string,string],{version:number;input:string}>(`SELECT r.version,r.input FROM order_requirements_revisions r
  LEFT JOIN order_finalizations f ON f.tenant_id=r.tenant_id AND f.location_id=r.location_id AND f.order_id=r.order_id
  WHERE r.tenant_id=? AND r.location_id=? AND r.order_id=? AND (f.order_id IS NULL OR r.version=f.requirements_version)
  ORDER BY r.version DESC LIMIT 1`).get(ctx.tenantId,ctx.locationId,id);
 if(!row)return null;
 let input:unknown;
 try{input=JSON.parse(row.input);}catch{throw new CommandError('INTERNAL_ERROR');}
 if(!validRequirementsInput(input))throw new CommandError('INTERNAL_ERROR');
 return {version:row.version,input};
}

// Each edit remains immutable. A→B→A supersedes the first quote, while an edit to
// another requirements field at the same promised time leaves the quote valid.
export function exactTimeUnchangedSince(db:Database,ctx:CommandContext,id:string,agreement:ExactDeliveryAgreement,currentVersion:number):boolean{
 if(agreement.requirementsVersion>currentVersion)return false;
 return !db.prepare(`SELECT 1 FROM order_requirements_revisions
  WHERE tenant_id=@tenant AND location_id=@location AND order_id=@id AND version>@quoted AND version<=@current
  AND (json_extract(input,'$.timeMode') IS NOT 'exact' OR json_extract(input,'$.date') IS NOT @date
   OR json_extract(input,'$.timeFrom') IS NOT @timeFrom OR json_extract(input,'$.timeTo') IS NOT '') LIMIT 1`)
  .get({tenant:ctx.tenantId,location:ctx.locationId,id,quoted:agreement.requirementsVersion,current:currentVersion,
   date:agreement.date,timeFrom:agreement.timeFrom});
}
