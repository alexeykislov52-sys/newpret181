param([string]$Address='',[string]$Mode='auto')
# Диагностика: как Outlook будет отправлять с указанного адреса (учётная запись или дополнительный ящик).
# Выход: ACCOUNT|адрес (список учётных записей), RESULT|account|shared|none|default|текст
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference='Continue'
function Say([string]$s){ [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
try { $outlook=New-Object -ComObject Outlook.Application; $ns=$outlook.GetNamespace('MAPI') }
catch { Write-Error 'Не удалось запустить Outlook через COM (нужен классический Outlook).'; exit 1 }
$found=$false
foreach($x in $ns.Accounts){ try { Say ('ACCOUNT|'+[string]$x.SmtpAddress); if($Address -and ([string]$x.SmtpAddress) -ieq $Address){ $found=$true } } catch {} }
if(-not $Address){ Say 'RESULT|default|Адрес не указан: письма уйдут с учётной записи Outlook по умолчанию.'; exit 0 }
if($found -and $Mode -ne 'shared'){ Say 'RESULT|account|Найдена как учётная запись Outlook — отправка через SendUsingAccount.'; exit 0 }
if($Mode -eq 'account'){ Say 'RESULT|none|Выбран способ «Только учётная запись», но такой учётной записи в Outlook нет.'; exit 0 }
$rec=$ns.CreateRecipient($Address); $null=$rec.Resolve()
if($rec.Resolved){ Say 'RESULT|shared|Не учётная запись, но адрес найден в Outlook — отправка от имени дополнительного/общего ящика (нужно право «Отправить как» или «Отправить от имени»).' }
else { Say 'RESULT|none|Адрес не найден ни среди учётных записей, ни среди ящиков Outlook. Проверьте адрес и подключение ящика.' }
