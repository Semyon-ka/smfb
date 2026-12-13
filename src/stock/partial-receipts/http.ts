import type {Database} from 'better-sqlite3';
import type {FastifyInstance} from 'fastify';
import {withSessionAccess} from '../../access/policy.js';
import {executeSessionCommand} from '../../access/sessions.js';
import {CommandError} from '../../platform/commands.js';
import type {DiagnosticSink} from '../../platform/logging.js';
import {partialReceiptCommands,readReceiptSheet,receiptSheets,receiptSheetHistory,partialCorrectionOptions} from './store.js';

export function installPartialReceipts(api:FastifyInstance,db:Database,locationId:string,diagnosticSink?:DiagnosticSink):void{
  api.post('/stock/receipt-sheets/commands',(request,reply)=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    const body=request.body as {type?:unknown}|null;
    if(!body||typeof body.type!=='string'||!Object.hasOwn(partialReceiptCommands,body.type))throw new CommandError('VALIDATION_ERROR');
    const result=executeSessionCommand(db,request.session.sessionId,locationId,body,partialReceiptCommands[body.type]!,
      {correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
    return reply.code(result.outcome==='version_conflict'?409:200).send(result);
  });
  api.get<{Querystring:{after?:unknown}}>('/stock/receipt-sheets',request=>{
    if(Object.keys(request.query).some(key=>key!=='after')||(request.query.after!==undefined&&typeof request.query.after!=='string'))throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>receiptSheets(db,ctx,request.query.after as string|undefined));
  });
  api.get<{Params:{id:string}}>('/stock/receipt-sheets/:id',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readReceiptSheet(db,ctx,request.params.id));
  });
  api.get<{Params:{id:string;lineId:string}}>('/stock/receipt-sheets/:id/lines/:lineId/correction-options',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>partialCorrectionOptions(db,ctx,request.params.id,request.params.lineId));
  });
  api.get<{Params:{id:string};Querystring:{after?:string}}>('/stock/receipt-sheets/:id/history',request=>{
    const after=request.query.after??'0';
    if(Object.keys(request.query).some(key=>key!=='after')||typeof after!=='string'||!/^(0|[1-9][0-9]{0,15})$/.test(after)||!Number.isSafeInteger(Number(after)))throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>receiptSheetHistory(db,ctx,request.params.id,Number(after)));
  });
}
