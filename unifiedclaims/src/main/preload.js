'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Все вызовы возвращают данные или бросают Error с понятным текстом (и code/usage для диалогов подтверждения)
async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) { const e = new Error(r.error); e.code = r.code; e.usage = r.usage; e.sent = r.sent; throw e; }
  return r.data;
}
const c = (channel) => (...a) => call(channel, ...a);

contextBridge.exposeInMainWorld('uc', {
  dashboard: c('dashboard'), openDataFolder: c('data:folder'), auditList: c('audit:list'),
  listSuppliers: c('suppliers:list'), getSupplier: c('suppliers:get'), saveSupplier: c('suppliers:save'), supplierUsage: c('suppliers:usage'), deleteSupplier: c('suppliers:delete'), deleteSuppliers: c('suppliers:delete-many'), markSentManual: c('claims:mark-sent-manual'),
  saveSignatory: c('signatories:save'), deleteSignatory: c('signatories:delete'),
  listConsumers: c('consumers:list'), saveConsumer: c('consumers:save'), consumerUsage: c('consumers:usage'), consumerHistory: c('consumers:history'), addConsumerComment: c('consumers:comment-add'), updateConsumerComment: c('consumers:comment-update'), deleteConsumerComment: c('consumers:comment-delete'), deleteConsumers: c('consumers:delete'), mergeConsumers: c('consumers:merge'),
  listContracts: c('contracts:list'), listAllContracts: c('contracts:all'), saveContract: c('contracts:save'), deleteContract: c('contracts:delete'), contractLines: c('contracts:lines'),
  importPick: c('import:pick'), importPlan: c('import:plan'), importCommit: c('import:commit'), importBatches: c('import:batches'), importRollback: c('import:rollback'), wipeData: c('data:wipe'),
  listClaims: c('claims:list'), getClaim: c('claims:get'), createClaim: c('claims:create'), createClaimsBulk: c('claims:bulk'), updateClaim: c('claims:update'), deleteClaims: c('claims:delete'),
  setClaimSignatory: c('claims:set-signatory'), listSignatories: c('claims:signatories'),
  generateClaim: c('claims:generate'), previewClaimHtml: c('claims:preview-html'), openClaimInWord: c('claims:open-word'), approveClaim: c('claims:approve'), approveClaimsBulk: c('claims:approve-bulk'), openFile: c('claims:open-file'), sendClaim: c('claims:send'),
  listSends: c('mail:sends'), checkMail: c('mail:check'), checkSender: c('mail:check-sender'), openSendLog: c('mail:log'), anBatches: c('an:batches'), anCompare: c('an:compare'), anTrend: c('an:trend'), anEffect: c('an:effect'), exportTable: c('export:table'), aoStats: c('ao:stats'),
  jobsState: c('jobs:state'), generateMany: c('jobs:generate'), pauseGenerate: c('jobs:gen-pause'), resumeGenerate: c('jobs:gen-resume'), cancelGenerate: c('jobs:gen-cancel'), sendMany: c('jobs:send'),
  onJobs: (cb) => ipcRenderer.on('jobs:progress', (_e, state) => cb(state)),
  listTemplates: c('templates:list'), addTemplate: c('templates:add'), setSupplierTemplate: c('suppliers:set-template'), inspectTemplate: c('templates:inspect'), setDefaultTemplate: c('templates:default'), renameTemplate: c('templates:rename'), deleteTemplate: c('templates:delete'), openTemplate: c('templates:open'), openTemplatesFolder: c('templates:folder'),
  crmMeta: c('crm:meta'), crmDashboard: c('crm:dashboard'), crmQueue: c('crm:queue'), crmBadge: c('crm:badge'), crmCases: c('crm:cases'), crmCase: c('crm:case'), crmAssignees: c('crm:assignees'), crmMe: c('crm:me'),
  crmOpen: c('crm:open'), crmStage: c('crm:stage'), crmClose: c('crm:close'), crmReopen: c('crm:reopen'), crmAssign: c('crm:assign'), crmActivity: c('crm:activity'),
  crmTaskAdd: c('crm:task-add'), crmTaskUpdate: c('crm:task-update'), crmPromiseAdd: c('crm:promise-add'), crmPromiseSet: c('crm:promise-set'),
  crmPlanCreate: c('crm:plan-create'), crmPlanCancel: c('crm:plan-cancel'), crmPlanPay: c('crm:plan-pay'), crmMessage: c('crm:message'), crmCfg: c('crm:cfg'), crmCfgSave: c('crm:cfg-save'), crmSync: c('crm:sync'),
  insMeta: c('ins:meta'), insOverview: c('ins:overview'), insPivot: c('ins:pivot'), insDrill: c('ins:drill'), insFlow: c('ins:flow'), insForecast: c('ins:forecast'), insAnomalies: c('ins:anomalies'), insActions: c('ins:actions'), insScorecard: c('ins:scorecard'), insCohorts: c('ins:cohorts'),
  linkSearch: c('link:search'), linkConsumer: c('link:consumer'), linkSupplier: c('link:supplier'),
  exportExcel: c('export:excel'), restoreBackup: c('data:restore'), listBackups: c('data:backups'), backupNow: c('data:backup-now'),
});
