import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import organizations from './migrations/001-organizations.js';
import locations from './migrations/002-locations.js';
import commands from './migrations/003-commands.js';
import audit from './migrations/004-audit.js';
import access from './migrations/005-access.js';
import policy from './migrations/006-policy.js';
import media from './migrations/007-media.js';
import mediaHttpLimits from './migrations/008-media-http-limits.js';
import outbox from './migrations/009-outbox.js';
import workerRuns from './migrations/010-worker-runs.js';
import settings from './migrations/011-settings.js';
import customers from './migrations/012-customers.js';
import stock from './migrations/013-stock.js';
import stockRequests from './migrations/014-stock-requests.js';
import stockVisibility from './migrations/015-stock-visibility.js';
import stockRequestPhotos from './migrations/016-stock-request-photos.js';
import moneyLedger from './migrations/017-money-ledger.js';
import orderDrafts from '../orders/migration.js';
import orderRecipients from '../orders/validation/migration.js';
import orderRequirements from '../orders/validation/requirements-migration.js';
import orderPricing from '../orders/pricing/migration.js';
import orderFinalizations from '../orders/validation/finish-migration.js';
import chatInbox from '../chat/inbox/migration.js';
import chatOutbound from '../chat/outbound/migration.js';
import orderCustomers from '../orders/customer-migration.js';
import chatTemplates from '../chat/templates/migration.js';
import stockPrices from '../stock/prices/migration.js';
import cashPeriod from '../cash/migration.js';
import stockReceipts from '../stock/receipts/migration.js';
import receiptCorrections from '../stock/receipts/correction-migration.js';
import bouquetAssemblies from '../bouquets/assembly/migration.js';
import partialReceipts from '../stock/partial-receipts/migration.js';
import partialReceiptCorrections from '../stock/partial-receipts/correction-migration.js';
import fulfillmentAdmission from '../fulfillment/migration.js';
import bouquetOrderUnits from '../bouquets/assembly/order-migration.js';
import materialTransfers from '../stock/transfers/migration.js';
import readyTransfers from '../stock/transfers/ready-migration.js';
import orderRecipientContacts from '../orders/validation/contact-migration.js';
import orderRecipientRestoreCutoffs from '../orders/validation/contact-restore-migration.js';
import recoveryAuthorization from '../access/recovery-authorization-migration.js';
import storePairServiceProofs from '../store-pair/migration.js';
import storePairOrderRejections from '../store-pair/order-rejection-migration.js';
import recipientContactRecoveryMarkers from '../orders/validation/contact-marker-migration.js';
import chatReadState from '../ui/chats/read-state-migration.js';
import bouquetDisassembly from '../bouquets/assembly/disassembly-migration.js';
import bouquetComponentEdits from '../bouquets/assembly/component-edit-migration.js';
import orderReadyBouquets from '../orders/ready-bouquet-migration.js';
import orderAssembledBouquetReleases from '../orders/assembled-bouquet-release-migration.js';
import bouquetMarkdowns from '../bouquets/assembly/markdown-migration.js';
import customerCustody from '../bouquets/assembly/customer-custody-migration.js';
import deliveryCalendar from '../settings/delivery-calendar-migration.js';
import transferReceiptReversals from '../stock/transfers/receipt-reversal-migration.js';
import courierExpenses from '../fulfillment/courier-expense-migration.js';
import orderConfirmedEdits from '../orders/confirmed-edit-migration.js';
import transferSurplusObservations from '../stock/transfers/surplus-migration.js';
import stockPhysicalCounts from '../stock/counts/migration.js';
import stockWriteoffCorrections from '../stock/writeoffs/correction-migration.js';
import onboardingQuickSales from '../sales/quick-sale-migration.js';
import fulfillmentReadiness from '../fulfillment/readiness-migration.js';
import stockOpenings from '../stock/openings/migration.js';
import orderCustomerContacts from '../orders/customer-contact-migration.js';
import orderInboxPhotos from '../orders/inbox-photo-migration.js';
import chatOutboundAttention from '../chat/attention/migration.js';
import orderDraftReferenceLines from '../orders/inbox-draft-line-migration.js';
import chatAttentionActions from '../chat/attention/actions-migration.js';
import orderCustomerPhoneCorrections, {buyerPhoneCleanupTriggers} from '../orders/customer-phone-correction-migration.js';
import telegramCredentials from '../chat/telegram/credentials-migration.js';
import telegramPairing from '../chat/telegram/pairing-migration.js';
import telegramRuntime from '../chat/telegram/runtime-migration.js';
import cashInternalMovements from '../cash/movements-migration.js';
import todayPublication from '../catalog/today/publication-migration.js';
import catalogVariantPrices from '../catalog/variant-price-migration.js';
import todayPhotoApproval from '../catalog/today/photo-approval-migration.js';
import manualPayments, { assertManualPaymentsSchema } from '../staff/manual-payments/schema-sql.js';
import orderCreationOrigins from '../orders/creation-origin-migration.js';
import orderDistrictEvidence from '../orders/district-evidence-migration.js';
import orderAutomaticDeliveryQuotes from '../orders/pricing/automatic-delivery-migration.js';
import { transaction } from './transaction.js';

export type Migration = Readonly<{ version: number; name: string; sql: string }>;

export const migrations: readonly Migration[] = [organizations, locations, commands, audit, access, policy, media, mediaHttpLimits, outbox, workerRuns, settings, customers, stock, stockRequests, stockVisibility, stockRequestPhotos, moneyLedger, orderDrafts, orderRecipients, orderRequirements, orderPricing, orderFinalizations, chatInbox, chatOutbound, orderCustomers, chatTemplates, stockPrices, cashPeriod, stockReceipts, receiptCorrections, bouquetAssemblies, partialReceipts, partialReceiptCorrections, fulfillmentAdmission,bouquetOrderUnits,materialTransfers,readyTransfers,orderRecipientContacts,orderRecipientRestoreCutoffs,recoveryAuthorization,storePairServiceProofs,storePairOrderRejections,recipientContactRecoveryMarkers,chatReadState,bouquetDisassembly,bouquetComponentEdits,orderReadyBouquets,orderAssembledBouquetReleases,bouquetMarkdowns,customerCustody,deliveryCalendar,transferReceiptReversals,courierExpenses,orderConfirmedEdits,transferSurplusObservations,stockPhysicalCounts,stockWriteoffCorrections,onboardingQuickSales,fulfillmentReadiness,stockOpenings,orderCustomerContacts,orderInboxPhotos,chatOutboundAttention,orderDraftReferenceLines,chatAttentionActions,orderCustomerPhoneCorrections,telegramCredentials,telegramPairing,telegramRuntime,cashInternalMovements,todayPublication,catalogVariantPrices,todayPhotoApproval,manualPayments,orderCreationOrigins,orderDistrictEvidence,orderAutomaticDeliveryQuotes];
type Applied = { version: number; name: string; checksum: string };
const checksum = (sql: string) => createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
const hasLedger = (db: Database) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get();

function validateSequence(definitions: readonly Migration[]): void {
  if (!definitions.length || definitions.some((item, index) => item.version !== index + 1 || !/^[a-z][a-z0-9_-]*$/.test(item.name) || !item.sql.trim())) throw new Error('INVALID_MIGRATION_SEQUENCE');
}

function readPrefix(db: Database, definitions: readonly Migration[]): number {
  const rows = db.prepare<[], Applied>('SELECT version,name,checksum FROM schema_migrations ORDER BY version').all();
  for (const [index, row] of rows.entries()) {
    const expected = definitions[index];
    if (!expected || row.version !== expected.version || row.name !== expected.name || row.checksum !== checksum(expected.sql)) throw new Error('MIGRATION_HISTORY_MISMATCH');
  }
  return rows.length;
}

export function assertSchema(db: Database): void {
  if (!hasLedger(db)) throw new Error('MIGRATION_REQUIRED');
  if (readPrefix(db, migrations) !== migrations.length) throw new Error('MIGRATION_REQUIRED');
  assertManualPaymentsSchema(db);
  db.prepare('SELECT tenant_id,location_id,order_id,command_id,kind,source_id,identity_id FROM order_creation_origins LIMIT 0').all();
  db.prepare(`SELECT tenant_id,location_id,order_id,version,recipient_version,origin_command_id,settings_document_id,
    settings_version,decision,code,command_id FROM order_district_evidence LIMIT 0`).all();
  db.prepare('SELECT tenant_id,location_id,identity_id,family,version FROM order_chat_binding_versions LIMIT 0').all();
  db.prepare(`SELECT tenant_id,location_id,calculation_id,order_id,recipient_version,origin_command_id,
    binding_version,buyer_version,district_version FROM order_automatic_delivery_quotes LIMIT 0`).all();
  db.prepare(`SELECT sequence,tenant_id,location_id,register_id,period_id,workday_id,actor_id,command_id,
    kind,method,amount_minor,purpose,comment,settings_document_id,settings_version,occurred_at
    FROM cash_internal_movements LIMIT 0`).all();
  db.prepare(`SELECT tenant_id,location_id,site_id,profile,origin,publication_id,generation,version,draft_json,live_json
    FROM today_publication_state LIMIT 0`).all();
  db.prepare('SELECT id,tenant_id,location_id,site_id,profile,origin,offer_id,generation,revision,created_by,media_id,bound_by FROM today_photo_sources LIMIT 0').all();
  db.prepare('SELECT target_id,tenant_id,private_hash,photo_url,approved_by,approved_at,revoked_by,revoked_at FROM today_photo_approvals LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,title FROM catalog_cards LIMIT 0').all();
  db.prepare(`SELECT tenant_id,location_id,card_id,variant_id,version,size_label,unit_price_minor,archived
    FROM catalog_variant_revisions LIMIT 0`).all();
  db.prepare(`SELECT tenant_id,location_id,order_id,applied_version,line_id,variant_id,price_version
    FROM order_catalog_variant_prices LIMIT 0`).all();
  db.prepare('SELECT tenant_id,location_id,version,nonce,ciphertext,tag FROM telegram_channel_credentials LIMIT 0').all();
  db.prepare('SELECT id,tenant_id,location_id,credential_version,actor_id,bot_id,challenge_hash,opened_at,expires_at,chat_id,source_id FROM telegram_channel_pairings LIMIT 0').all();
  db.prepare('SELECT id,tenant_id,location_id,bot_id,started_at,finished_at FROM telegram_t07_runtime_runs LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,media_id,order_id,line_id,identity_id,message_sequence,message_revision,media_index,source_sequence,command_id FROM order_inbox_photos LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,line_id,version,media_id,command_id,actor_id,occurred_at FROM order_draft_reference_lines LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,line_id,version,command_id,actor_id,occurred_at FROM order_draft_reference_line_discards LIMIT 0').all();
  db.prepare('SELECT message_id,incoming_sequence,incoming_revision FROM chat_outbound_attention LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,identity_id,version,command_id,actor_id,action FROM chat_attention_actions LIMIT 0').all();
  db.prepare('SELECT tenant_id,command_id,incoming_sequence,incoming_revision FROM chat_attention_dismissals LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,identity_id FROM chat_attention_spam LIMIT 0').all();
  db.prepare('SELECT issuer,jti FROM store_pair_service_proofs LIMIT 0').all();
  db.prepare('SELECT tenant_id,storefront_id,request_id,issuer,subject,intent_sha256 FROM store_pair_order_rejections LIMIT 0').all();
  db.prepare('SELECT tenant_id,storefront_id,request_id,quote_ref,quote_json FROM store_pair_quote_history LIMIT 0').all();
  db.prepare('SELECT singleton FROM store_pair_restore_quarantine LIMIT 0').all();
  db.prepare('SELECT revocation_id,tenant_id,storefront_id,issuer,session_id,epoch FROM store_pair_revocations LIMIT 0').all();
  db.prepare('SELECT tenant_id,storefront_id,request_id,issuer,subject,intent_sha256,issued_at_ms,quote_json FROM store_pair_quotes LIMIT 0').all();
  db.prepare('SELECT tenant_id,storefront_id,request_id,issuer,subject,state,business_order_id,receipt_id,consent_ref,intent_sha256,consent_json,quote_json FROM store_pair_order_links LIMIT 0').all();
  db.prepare('SELECT tenant_id,member_id,enabled FROM store_pair_members LIMIT 0').all();
  db.prepare('SELECT proof_sha256,tenant_id,storefront_id,customer_issuer,customer_subject,member_id,expires_at_ms FROM store_pair_member_invites LIMIT 0').all();
  db.prepare('SELECT tenant_id,customer_issuer,customer_subject,member_id,proof_sha256,receipt_id FROM store_pair_member_links LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,recipient_version,phone,expires_at FROM order_recipient_contacts LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,dialog_id,phone,expires_at FROM order_customer_contacts LIMIT 0').all();
  db.prepare('SELECT contact_version,actor_id,occurred_at,outcome FROM order_customer_contact_reads LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,customer_id,selection_version,phone,expires_at FROM order_customer_phone_corrections LIMIT 0').all();
  db.prepare('SELECT contact_version,actor_id,outcome,occurred_at FROM order_customer_phone_correction_reads LIMIT 0').all();
  const cleanupTrigger=db.prepare<[string,string,string]>(
    "SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=? AND tbl_name=? AND sql=?");
  if (buyerPhoneCleanupTriggers.some(([name,table,sql])=>!cleanupTrigger.get(name,table,sql))) throw new Error('MIGRATION_REQUIRED');
  db.prepare('SELECT sequence,tenant_id,location_id,order_id,recipient_version,kind FROM recipient_contact_recovery_markers LIMIT 0').all();
  db.prepare('SELECT order_id,actor_id,recipient_version,occurred_at,outcome FROM order_recipient_contact_reads LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,reject_through FROM order_recipient_restore_cutoffs LIMIT 0').all();
  db.prepare('SELECT generation,attempt_id,proof_sha256,cutoffs_sha256 FROM recipient_recovery_authorization LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,command_id,actor_id,workday_id,work_date,recorded_at,settings_document_id,settings_version,policy_mode,stock_accounting,total_minor,lines FROM quick_sales LIMIT 0').all();
  // Detect a broken restore that retained the ledger but lost foundation tables/columns.
  db.prepare('SELECT tenant_id,id,transfer_id,line_id,transfer_version,location_id,actor_id,command_id,units,comment,recorded_at FROM stock_transfer_surplus_observations LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,lot_id,lot_version,was_assembled,previous_units,actual_units,delta_units,surplus_lot_id,reason,actor_id,occurred_at FROM stock_counts LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,count_id,recipient_id FROM stock_count_notifications LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,writeoff_id,lot_id,lot_version,was_assembled,previous_units,actual_units,delta_units,reason,settings_document_id,settings_version,actor_id,occurred_at FROM stock_writeoff_corrections LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,correction_id,recipient_id FROM stock_writeoff_correction_notifications LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,command_id,item_group,line_count,actor_id,occurred_at FROM stock_openings LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,opening_id,line_number,product_id,actual_units,retail_price_minor,lot_id FROM stock_opening_lines LIMIT 0').all();
  db.prepare('SELECT tenant_id,id,source_location_id,destination_location_id,actor_id,command_id FROM stock_bouquet_transfers LIMIT 0').all();
  db.prepare('SELECT tenant_id,transfer_id,id,bouquet_id,instance_version FROM stock_bouquet_transfer_lines LIMIT 0').all();
  db.prepare('SELECT tenant_id,transfer_id,version,action,input,snapshot,actor_id,command_id,command_location_id FROM stock_bouquet_transfer_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,bouquet_id,version,transfer_id,transfer_line_id,action,actor_id,command_id,command_location_id FROM bouquet_placement_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,bouquet_id,version,origin_location_id,location_id,source_location_id,destination_location_id,transfer_id FROM bouquet_current_placement LIMIT 0').all();
  db.prepare('SELECT bouquet_transfer_id,bouquet_transfer_line_id,bouquet_id,bouquet_component_line_number FROM stock_movements LIMIT 0').all();
  db.prepare('SELECT tenant_id,id,source_location_id,destination_location_id,actor_id,command_id FROM stock_transfers LIMIT 0').all();
  db.prepare('SELECT tenant_id,transfer_id,id,lot_id,units,was_assembled,product_snapshot FROM stock_transfer_lines LIMIT 0').all();
  db.prepare('SELECT tenant_id,transfer_id,version,action,input,snapshot,actor_id,command_id,command_location_id FROM stock_transfer_events LIMIT 0').all();
  db.prepare('SELECT command_location_id,transfer_id,transfer_line_id FROM stock_movements LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,bouquet_id,order_id,line_id,unit_number,order_version,fulfillment_version,actor_id,command_id FROM bouquet_order_units LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,bouquet_id,order_id,line_id,unit_number,reserved_at_instance_version FROM bouquet_order_binding LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,bouquet_id,order_id,line_id,unit_number,reserved_at_instance_version FROM bouquet_active_order_binding LIMIT 0').all();
  db.prepare('SELECT tenant_id,issue_id,bouquet_id,location_id,order_id,line_id,unit_number,placement_version,composition_version,actor_id,command_id,occurred_at,recorded_at FROM bouquet_customer_issues LIMIT 0').all();
  db.prepare('SELECT tenant_id,issue_id,placement_version,actor_id,command_id,location_id,occurred_at,recorded_at FROM bouquet_customer_returns LIMIT 0').all();
  db.prepare('SELECT customer_issue_id FROM bouquet_current_placement LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,bouquet_id,instance_version,version,actor_id,command_id,occurred_at FROM order_assembled_bouquet_releases LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,command_id,version,effect_type FROM ready_bouquet_command_effects LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,order_version,action,old_stage,stage,old_executor_id,executor_id,admission,comment,actor_id,command_id,occurred_at FROM fulfillment_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,amount_minor,actor_id,command_id FROM courier_expense_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,order_version,kind,published_version,changes,requires_ack,actor_id,command_id,occurred_at FROM order_confirmed_edit_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,sheet_id,line_id,version,lot_version,old_data,new_data,correction_reason,settings_document_id,settings_version,actor_id,command_id,created_at FROM stock_receipt_sheet_corrections LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,title,prepared_by,command_id,prepared_at FROM stock_receipt_sheets LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,sheet_id,id,line_number,product_id,product_snapshot,quantity_input,expected_units,retail_price_minor FROM stock_receipt_sheet_lines LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,sheet_id,version,action,actor_id,command_id,occurred_at FROM stock_receipt_sheet_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,sheet_id,line_id,version,lot_id,quantity_input,received_units,good_units,defect_units,defect_reason,settings_document_id,settings_version,received_at,retail_price_minor,actor_id,command_id,created_at FROM stock_receipt_sheet_confirmations LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,version,name,repeat_of,input,snapshot,actor_id,command_id,created_at FROM bouquet_assemblies LIMIT 0').all();
  db.prepare('SELECT tenant_id,bouquet_id,line_number,lot_id,lot_version,retail_price_version,retail_price_minor,quantity,was_assembled,kind,included_in_decoration FROM bouquet_components LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,bouquet_id,actor_id,command_id,disposition FROM bouquet_disassemblies LIMIT 0').all();
  db.prepare('SELECT tenant_id,bouquet_id,version,placement_version,location_id,removed_line,replacement,movement_reason,reason,snapshot,actor_id,command_id FROM bouquet_component_edits LIMIT 0').all();
  db.prepare('SELECT tenant_id,bouquet_id,version,placement_version,location_id,amount_minor,reason,snapshot,actor_id,command_id,created_at FROM bouquet_markdowns LIMIT 0').all();
  db.prepare('SELECT tenant_id,bouquet_id,version,placement_version,location_id,snapshot,actor_id,command_id,created_at,event FROM bouquet_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,bouquet_id,line_number,lot_id,quantity,was_assembled FROM bouquet_active_components LIMIT 0').all();
  db.prepare('SELECT id,name FROM organizations LIMIT 0').all();
  db.prepare('SELECT tenant_id,id,kind,name FROM locations LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,version,current_period_id,responsible_id FROM cash_registers LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,state,opened_by,opened_at,closed_at FROM cash_periods LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,actual_minor,expected_minor,difference_minor,movement_cursor,ledger_cursor,internal_movement_cursor FROM cash_counts LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,declared_work_date,started_at FROM cash_work_starts LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,start_id,finished_at FROM cash_work_finishes LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,period_id,actor_id,workday_id FROM cash_participations LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,money_fact_id,sequence,period_id FROM cash_ledger_receipts LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,register_id,delta_minor,reporting_only,sequence FROM cash_movements LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,register_id,version,command_id FROM cash_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,count_id,recipient_id FROM cash_notifications LIMIT 0').all();
  db.prepare('SELECT tenant_id,command_id,actor_id,location_id,fingerprint,type,object_id,expected_version,outcome,result_version,result_data,occurred_at FROM commands LIMIT 0').all();
  db.prepare('SELECT sequence,tenant_id,location_id,command_id,object_id,type,actor_id,from_version,to_version,occurred_at,correlation_id,reason FROM command_audit LIMIT 0').all();
  db.prepare('SELECT tenant_id,id,login,password_hash,disabled,session_epoch,created_at FROM staff_accounts LIMIT 0').all();
  db.prepare('SELECT token_hash,tenant_id,account_id,session_epoch,issued_at,expires_at,revoked_at FROM staff_sessions LIMIT 0').all();
  db.prepare('SELECT key_hash,attempts,expires_at FROM login_limits LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,account_id,role,enabled,grants,allow_extra,denies,version,template_version FROM staff_assignments LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,actor_id,target_kind,target_id,source_bytes,source_hash,complete_command_id,state,version,created_at,expires_at,body,body_hash,width,height FROM media_uploads LIMIT 0').all();
  db.prepare('SELECT tenant_id,media_id,previous_state,expired_at FROM media_expirations LIMIT 0').all();
  db.prepare('SELECT tenant_id,actor_id,bucket,attempts,expires_at FROM media_http_limits LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,actor_id,command_type,kind,object_id,object_version,route_revision,assignment_id,assignment_version,account_epoch,state,version,attempt,generation,created_at,available_at,lease_owner,lease_token,lease_until,outcome,external_ref FROM outbox_jobs LIMIT 0').all();
  db.prepare('SELECT sequence,tenant_id,job_id,version,state,reason,attempt,generation,worker_id,external_ref,occurred_at FROM outbox_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,state,reason,started_at,heartbeat_at FROM worker_runs LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id FROM settings_documents LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,document_id,version,configuration,actor_id,command_id,created_at FROM settings_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id FROM delivery_calendar_documents LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,document_id,version,schedule,actor_id,command_id FROM delivery_calendar_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,version,first_name,last_name,name_search,note,created_at FROM customers LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,customer_id,phone,position FROM customer_phones LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,available FROM telegram_connections LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,connection_id,peer_id,chat_id,username,display_name,available FROM telegram_dialogs LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,customer_id,dialog_id FROM customer_telegram_links LIMIT 0').all();
  db.prepare('SELECT tenant_id,id,version,name,description,category,properties,unit,created_at FROM stock_products LIMIT 0').all();
  db.prepare('SELECT tenant_id,id,origin_location_id,product_id,version,received_at,received_quantity,quantity_basis,retail_price_minor,purchase_price_minor,created_at FROM stock_lots LIMIT 0').all();
  db.prepare('SELECT sequence,tenant_id,location_id,lot_id,command_id,actor_id,lot_version,line_number,kind,quantity,input_quantity,from_kind,from_ref,from_used,to_kind,to_ref,to_used,reason,occurred_at FROM stock_movements LIMIT 0').all();
  db.prepare('SELECT sequence,tenant_id,location_id,lot_id,lot_version,field,old_price_minor,new_price_minor,actor_id,command_id,occurred_at FROM stock_price_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,version,product_id,product_snapshot,quantity_input,received_units,good_units,defect_units,defect_reason,settings_document_id,settings_version,actor_id,command_id,created_at FROM stock_receipts LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,receipt_id,version,lot_version,old_data,new_data,correction_reason,settings_document_id,settings_version,actor_id,command_id,occurred_at FROM stock_receipt_corrections LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,lines,name_search,needed_at,created_by,command_id,created_at FROM stock_requests LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,request_id,version,action,status,fulfilled,comment,actor_id,command_id,occurred_at FROM stock_request_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,source_location_id FROM stock_source_links LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,link_id,version,enabled,actor_id,command_id,occurred_at FROM stock_source_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,lot_id,lot_version,quantity,comment,actor_id,command_id,occurred_at FROM stock_private_holds LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,request_id,line_id FROM stock_request_photo_targets LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,obligation_id,version,root_id,replaces_id,direction,payment_id,amount_minor,currency,method,verification_basis,reason,source,actor_id,recorded_at FROM money_facts LIMIT 0').all();
  db.prepare('SELECT tenant_id,last_number FROM order_numbers LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,number,version,stage,customer_id,created_by,created_at,cancelled_by,cancelled_at,cancel_reason,cancel_comment FROM orders LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,command_id,kind,actor_id,occurred_at,reason,comment FROM order_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,command_id,actor_id,occurred_at,input,resolved FROM order_recipient_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,previous_customer_id,customer_id,command_id,actor_id,occurred_at FROM order_customer_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,command_id,actor_id,occurred_at,input FROM order_requirements_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,order_id,order_version,version,settings_document_id,settings_version,calculation_input,delivery_tariff,snapshot,actor_id,command_id,occurred_at FROM order_price_calculations LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,calculation_id,items,actor_id,command_id,occurred_at FROM order_price_applications LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,recipient_version,requirements_version,pricing_version,customer_snapshot,command_id,actor_id,occurred_at FROM order_finalizations LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,order_id,version,action,order_version,fulfillment_version,basis_token,basis,photo_confirmed,reason,actor_id,command_id,occurred_at FROM fulfillment_readiness_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id,version,effective_stage FROM order_current LIMIT 0').all();
  db.prepare('SELECT id,tenant_id,location_id,platform,account_id,capabilities FROM chat_sources LIMIT 0').all();
  db.prepare('SELECT id,tenant_id,location_id,source_id,peer_id,chat_id,display_name,version FROM chat_identities LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,identity_id,customer_id FROM chat_identity_links LIMIT 0').all();
  db.prepare('SELECT sequence,source_id,event_id,identity_id,message_id,revision,kind,fingerprint,payload,body,body_hash,handling,occurred_at,received_at FROM chat_inbox_events LIMIT 0').all();
  db.prepare('SELECT identity_id,message_id,first_sequence,position,revision,text,media,state,occurred_at FROM chat_messages LIMIT 0').all();
  db.prepare('SELECT source_id,revision,enabled FROM chat_outbound_routes LIMIT 0').all();
  db.prepare('SELECT id,tenant_id,location_id,identity_id,source_id,original_author,version,text,attachments,created_at FROM chat_outbound_messages LIMIT 0').all();
  db.prepare('SELECT message_id,version,command_id,confirmer_id,route_revision,previous_job_id,decision,reconciliation_id,occurred_at FROM chat_outbound_revisions LIMIT 0').all();
  db.prepare('SELECT job_id,external_ref,message_id,message_version,content_hash,occurred_at FROM chat_outbound_fake_effects LIMIT 0').all();
  db.prepare('SELECT id,job_id,outcome,occurred_at FROM chat_outbound_reconciliations LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,id FROM chat_template_catalogs LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,catalog_id,version,templates,actor_id,command_id FROM chat_template_revisions LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,actor_id,identity_id,version,command_id,seen FROM chat_read_events LIMIT 0').all();
  db.prepare('SELECT tenant_id,location_id,actor_id,identity_id,first_sequence,revision,command_id FROM chat_seen_messages LIMIT 0').all();
}

// Only reviewed, bundled SQL is executable; never migrations received from API/AI/input.
// Migration SQL must not contain its own BEGIN/COMMIT, connection-global PRAGMA/ATTACH or external effects.
// Reviewed migration35 uses transaction-local defer_foreign_keys; COMMIT still checks all foreign keys.
export function migrate(db: Database, definitions: readonly Migration[] = migrations): number[] {
  validateSequence(definitions);
  return transaction(db, () => {
    if (!hasLedger(db)) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) throw new Error('UNMANAGED_DATABASE');
      db.exec(`CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY CHECK (version > 0),
        name TEXT NOT NULL UNIQUE,
        checksum TEXT NOT NULL CHECK (length(checksum) = 64),
        applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ) STRICT;`);
    }
    const count = readPrefix(db, definitions), applied: number[] = [];
    const record = db.prepare('INSERT INTO schema_migrations (version,name,checksum) VALUES (?,?,?)');
    for (const migration of definitions.slice(count)) {
      db.exec(migration.sql);
      record.run(migration.version, migration.name, checksum(migration.sql));
      applied.push(migration.version);
    }
    return applied;
  });
}
