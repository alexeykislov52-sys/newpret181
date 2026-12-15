param([string]$Since='',[string]$Extra='',[switch]$OnlyIfRunning)
# Проверка уведомлений Outlook (отчёты о недоставке, подтверждения доставки, задержки) по отправленным претензиям.
# Читаются «Входящие» всех учётных записей и подключённых ящиков, но только письма за период (быстро, без обхода всего ящика).
# Extra — адреса общих ящиков (через ;), отчёты по которым приходят не в «Входящие» основной учётной записи.
# OnlyIfRunning — не запускать Outlook, если он закрыт (для фоновой автопроверки).
# Выход: NOTICE|kind|received(UTC)|topic|subject|details  и  STAT|проверено ящиков|просмотрено писем[|skipped]
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference='Continue'
function Say([string]$s){ [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
function Clean([string]$s,[int]$n){ $t=($s -replace '[\r\n|]+',' ').Trim(); if($t.Length -gt $n){ $t=$t.Substring(0,$n) }; return $t }
if($OnlyIfRunning -and @(Get-Process -Name OUTLOOK -ErrorAction SilentlyContinue).Count -eq 0){ Say 'STAT|0|0|skipped'; exit 0 }
try { $outlook=New-Object -ComObject Outlook.Application; $ns=$outlook.GetNamespace('MAPI') }
catch { Write-Error 'Не удалось запустить Outlook через COM (нужен классический Outlook).'; exit 1 }

if($Since){ try { $from=[datetime]::SpecifyKind([datetime]::Parse($Since),'Utc').ToLocalTime() } catch { $from=(Get-Date).AddDays(-30) } } else { $from=(Get-Date).AddDays(-30) }
$from=$from.AddHours(-1)
$filter="[ReceivedTime] >= '"+$from.ToString('MM/dd/yyyy HH:mm',[Globalization.CultureInfo]::InvariantCulture)+"'"

$folders=@(); $seen=@{}
try { $f=$ns.GetDefaultFolder(6); $folders+=$f; $seen[[string]$f.StoreID]=1 } catch {}
try { foreach($x in $ns.Accounts){ try { $f=$x.DeliveryStore.GetDefaultFolder(6); if(-not $seen.ContainsKey([string]$f.StoreID)){ $folders+=$f; $seen[[string]$f.StoreID]=1 } } catch {} } } catch {}
# общие ящики, от имени которых уходили письма: отчёты могут приходить в их «Входящие»
foreach($addr in @($Extra -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })){
  try { $rec=$ns.CreateRecipient($addr); $null=$rec.Resolve(); if($rec.Resolved){ $f=$ns.GetSharedDefaultFolder($rec,6); if(-not $seen.ContainsKey([string]$f.StoreID)){ $folders+=$f; $seen[[string]$f.StoreID]=1 } } } catch {}
}

$looked=0
foreach($folder in $folders){
  try {
    $items=$folder.Items.Restrict($filter)
    $items.Sort('[ReceivedTime]',$true)
    $n=0
    foreach($item in $items){
      if($n -ge 1500){ break }; $n++; $looked++
      try {
        $cls=[string]$item.MessageClass
        $subj=[string]$item.Subject
        $kind=''
        if($cls -like 'REPORT.*.NDR*' -or $cls -like 'REPORT.*.NRN*' -or $subj -match '^(Undeliverable|Undelivered Mail|Delivery Status Notification \(Failure\)|Недоставлено|Не доставлено|Не удалось доставить|Сообщение не доставлено|Отчет о недоставке|Отчёт о недоставке|Mail delivery failed|Message not delivered|failure notice|Returned mail)'){ $kind='bounced' }
        elseif($cls -like 'REPORT.*.Delayed*' -or $subj -match '^(Delayed|Delivery Status Notification \(Delay\)|Задержка доставки|Доставка задержана)'){ $kind='delayed' }
        elseif($cls -like 'REPORT.*.DR' -or $subj -match '^(Delivered:|Доставлено:|Delivery Status Notification \(Success\))'){ $kind='delivered' }
        if(-not $kind){ continue }
        $topic=[string]$item.ConversationTopic
        $body=''; try { $body=[string]$item.Body } catch {}
        Say ('NOTICE|'+$kind+'|'+$item.ReceivedTime.ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss')+'|'+(Clean $topic 200)+'|'+(Clean $subj 200)+'|'+(Clean $body 1500))
      } catch {}
    }
  } catch {}
}
Say ('STAT|'+$folders.Count+'|'+$looked)
