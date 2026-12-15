'use strict';
// Текст письма в Outlook: берётся из карточки поставщика, поля вида {contract_number} подставляются из претензии.

const DEFAULT_MAIL_BODY = [
  'Здравствуйте!',
  '',
  'Направляем претензию по договору {contract_number}, КП {kp_number}.',
  'Сумма задолженности: {total} руб. (основной долг {debt} руб., пени {penalty} руб.).',
  '',
  'Претензия во вложении.',
].join('\n');

const MAIL_FIELDS = ['consumer_name', 'supplier_name', 'contract_number', 'kp_number', 'claim_ref', 'premises_address', 'debt', 'penalty', 'total'];

const fmt = (n) => Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function mailValues(claim) {
  return {
    consumer_name: claim.consumer_name || '',
    supplier_name: claim.supplier_name || '',
    contract_number: claim.contract_number || '—',
    kp_number: claim.kp_number || '—',
    claim_ref: claim.claim_ref || String(claim.id || ''),
    premises_address: claim.premises_address || '',
    debt: fmt(claim.debt),
    penalty: fmt(claim.penalty),
    total: fmt(claim.total),
  };
}

/** Подставляет значения в текст письма. Неизвестные поля остаются как есть, чтобы опечатку было видно. */
function renderMailBody(template, claim) {
  const text = String(template || '').trim() ? String(template) : DEFAULT_MAIL_BODY;
  const v = mailValues(claim);
  return text.replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(v, k) ? v[k] : m));
}

module.exports = { DEFAULT_MAIL_BODY, MAIL_FIELDS, renderMailBody };
