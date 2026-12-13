import type {Database} from 'better-sqlite3';
import type {FastifyInstance} from 'fastify';
import {withSessionAccess} from '../access/policy.js';
import {executeSessionCommand} from '../access/sessions.js';
import {CommandError} from '../platform/commands.js';
import type {DiagnosticSink} from '../platform/logging.js';
import {fulfillmentCommands,readFulfillmentView,readFulfillmentHistory} from './store.js';
import {readCourierExpense, readCourierExpenseEditContext, setCourierExpense} from './courier-expense.js';
import {readFulfillmentReadiness,readinessCommands} from './readiness.js';

const commands=Object.freeze({...fulfillmentCommands,...readinessCommands});

export function installFulfillment(api:FastifyInstance,db:Database,locationId:string,diagnosticSink?:DiagnosticSink):void{
 api.get<{Params:{id:string}}>('/fulfillment/:id/courier-expense',request=>{
  if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
  return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readCourierExpense(db,ctx,request.params.id));
 });
 api.get<{Params:{id:string}}>('/fulfillment/:id/courier-expense/edit-context',request=>{
  if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
  return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readCourierExpenseEditContext(db,ctx,request.params.id));
 });
 api.post('/fulfillment/delivery/courier-expense/commands',(request,reply)=>{
  if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
  const result=executeSessionCommand(db,request.session.sessionId,locationId,request.body,setCourierExpense,
   {correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
  return reply.code(result.outcome==='version_conflict'?409:200).send(result);
 });
 api.get<{Params:{id:string}}>('/fulfillment/:id',request=>{
  if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
  return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readFulfillmentView(db,ctx,request.params.id));
 });
 api.get<{Params:{id:string}}>('/fulfillment/:id/readiness',request=>{
  if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
  return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readFulfillmentReadiness(db,ctx,request.params.id));
 });
 api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/fulfillment/:id/history',request=>{
  const after=request.query['afterVersion']??'0';
  if(Object.keys(request.query).some(key=>key!=='afterVersion')||typeof after!=='string'||! /^(0|[1-9]\d{0,15})$/.test(after))throw new CommandError('VALIDATION_ERROR');
  return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readFulfillmentHistory(db,ctx,request.params.id,Number(after)));
 });
 api.post('/fulfillment/commands',(request,reply)=>{
  if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
  const type=request.body&&typeof request.body==='object'&&'type' in request.body?request.body.type:null;
  if(typeof type!=='string'||!Object.hasOwn(commands,type))throw new CommandError('VALIDATION_ERROR');
  const result=executeSessionCommand(db,request.session.sessionId,locationId,request.body,commands[type]!,
   {correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
  return reply.code(result.outcome==='version_conflict'?409:200).send(result);
 });
}
