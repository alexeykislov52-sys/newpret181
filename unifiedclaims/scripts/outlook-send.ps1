param([string]$JobFile)
# Отправка через классический Outlook в фоне: без окон писем и без показа программы.
# Письма отправляются ПО ОДНОМУ: следующее — только когда предыдущее реально покинуло «Исходящие» (плюс пауза между письмами),
# чтобы почтовый сервер не отбрасывал частые отправки. Если письма перестали уходить — остальные НЕ складываются в «Исходящие».
# Вход: JSON (UTF-8) { messages: [ { id, to, subject, body, attachments[], account, mode } ], pauseSec, logFile }
# Выход (построчно): SENT|id|способ, QUEUED|id|способ, STUCK|id, SKIPPED|id|причина, ERROR|id|текст, WARN|текст, DONE
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference='Stop'
function Say([string]$s){ [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
function Clean([string]$s){ return ($s -replace '[\r\n|]+',' ').Trim() }
$job = Get-Content -LiteralPath $JobFile -Raw -Encoding UTF8 | ConvertFrom-Json
$logFile=[string]$job.logFile
function Log([string]$s){ if($logFile){ try { Add-Content -LiteralPath $logFile -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss')+' '+$s) -Encoding UTF8 } catch {} } }
$pause=3; try { if($job.pauseSec -ne $null){ $pause=[Math]::Max(0,[Math]::Min(300,[int]$job.pauseSec)) } } catch {}

$wasRunning=@(Get-Process -Name OUTLOOK -ErrorAction SilentlyContinue).Count
try { $outlook=New-Object -ComObject Outlook.Application; $ns=$outlook.GetNamespace('MAPI') }
catch { Say 'ERROR|*|Не удалось запустить Outlook через COM. Нужен классический Outlook из Microsoft 365/Office (новый Outlook for Windows не поддерживается).'; exit 0 }
Log ('=== пачка: писем '+@($job.messages).Count+', пауза '+$pause+' с, Outlook уже был запущен: '+($wasRunning -gt 0))
try { if($ns.Offline){ Say 'WARN|Outlook в режиме «Работа автономно» — письма не уйдут, пока не включится подключение.'; Log 'Outlook OFFLINE' } } catch {}

$accounts=@(); try { foreach($x in $ns.Accounts){ $accounts+=$x; Log ('учётная запись: '+[string]$x.SmtpAddress) } } catch {}

# Ошибки отправки/получения Outlook пишем в журнал — по ним видно, почему письма не уходят
try {
  $act={ try { Add-Content -LiteralPath $Event.MessageData -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss')+' [Outlook: ошибка синхронизации] '+$Event.SourceArgs[0]+' '+$Event.SourceArgs[1]) -Encoding UTF8 } catch {} }
  foreach($so in $ns.SyncObjects){ try { $null=Register-ObjectEvent -InputObject $so -EventName OnError -Action $act -MessageData $logFile } catch {} }
} catch {}
function Sync-All { try { foreach($so in $ns.SyncObjects){ try { $so.Start() } catch {} } } catch {} }

$outboxes=@(); $seen=@{}
try { $f=$ns.GetDefaultFolder(4); $outboxes+=$f; $seen[[string]$f.StoreID]=1 } catch {}
foreach($x in $accounts){ try { $f=$x.DeliveryStore.GetDefaultFolder(4); if(-not $seen.ContainsKey([string]$f.StoreID)){ $outboxes+=$f; $seen[[string]$f.StoreID]=1 } } catch {} }
function In-Outbox([string]$guid){
  foreach($f in $outboxes){
    try { foreach($i in $f.Items){ try { $up=$i.UserProperties.Find('UCJob'); if($up -and ([string]$up.Value) -eq $guid){ return $true } } catch {} } } catch {}
  }
  return $false
}
function Wait-Gone([string]$guid,[int]$timeoutSec){
  $deadline=(Get-Date).AddSeconds($timeoutSec); $lastSync=Get-Date; Sync-All
  while((Get-Date) -lt $deadline){
    if(-not (In-Outbox $guid)){ return $true }
    if(((Get-Date)-$lastSync).TotalSeconds -gt 8){ Sync-All; $lastSync=Get-Date }
    Start-Sleep -Milliseconds 1500
  }
  return (-not (In-Outbox $guid))
}

$late=@(); $stuckRow=0; $first=$true
foreach($m in @($job.messages)){
  $id=[string]$m.id
  if($stuckRow -ge 2){ Say ('SKIPPED|'+$id+'|Outlook перестал передавать письма (два подряд остались в «Исходящих»), это письмо не отправлялось — повторите позже'); Log ('пропущено id='+$id); continue }
  try {
    if(-not $first -and $pause -gt 0){ Start-Sleep -Seconds $pause }
    $first=$false
    $mail=$outlook.CreateItem(0)
    $mail.To=[string]$m.to
    $mail.Subject=[string]$m.subject
    # Outlook ждёт переводы строк CRLF; одиночный LF в части конфигураций склеивает абзацы письма в одну строку
    $mail.Body=([string]$m.body) -replace "(?<!\r)\n","`r`n"
    foreach($a in @($m.attachments)){
      if(-not $a){ continue }
      if(Test-Path -LiteralPath $a){ $null=$mail.Attachments.Add((Resolve-Path -LiteralPath $a).Path) }
      else { throw ('Файл вложения не найден: '+$a) }
    }
    $account=([string]$m.account).Trim()
    $mode=([string]$m.mode).Trim(); if(-not $mode){ $mode='auto' }
    $via='default'
    if($account){
      $acc=$null
      if($mode -ne 'shared'){ foreach($x in $accounts){ try { if(([string]$x.SmtpAddress) -ieq $account){ $acc=$x; break } } catch {} } }
      if($acc){ $mail.SendUsingAccount=$acc; $via='account' }
      elseif($mode -eq 'account'){ throw ('В Outlook нет учётной записи '+$account+'. Добавьте её в Outlook как учётную запись или выберите в карточке поставщика способ «Дополнительный ящик».') }
      else {
        $rec=$ns.CreateRecipient($account); $null=$rec.Resolve()
        if(-not $rec.Resolved){ throw ('Ящик '+$account+' не найден в Outlook: это не учётная запись и не дополнительный ящик. Проверьте адрес.') }
        $mail.SentOnBehalfOfName=$account; $via='shared'
      }
    }
    # Запрос отчёта о доставке: без этого свойства подтверждения «Доставлено» в «Входящие» не приходят
    try { $mail.OriginatorDeliveryReportRequested=$true } catch {}
    $guid=[guid]::NewGuid().ToString()
    $prop=$mail.UserProperties.Add('UCJob',1,$false); $prop.Value=$guid
    $t0=Get-Date
    $tUtc=$t0.ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss')   # момент Send() — по нему программа сопоставляет отчёты о недоставке
    $mail.Send()
    Log ('id='+$id+' передано в Outlook ('+$via+', '+$account+'), жду выхода из «Исходящих»')
    if(Wait-Gone $guid 60){
      Say ('SENT|'+$id+'|'+$via+'|'+$tUtc); $stuckRow=0
      Log ('id='+$id+' ушло за '+[int]((Get-Date)-$t0).TotalSeconds+' с')
    } else {
      Say ('QUEUED|'+$id+'|'+$via+'|'+$tUtc); $stuckRow++
      $late+=,@($id,$guid)
      Log ('id='+$id+' осталось в «Исходящих» после 60 с')
    }
  } catch { Say ('ERROR|'+$id+'|'+(Clean $_.Exception.Message)); Log ('id='+$id+' ОШИБКА: '+$_.Exception.Message) }
}

# Добираем застрявшие: даём Outlook ещё время и повторно запускаем отправку/получение
if($late.Count -gt 0){
  $deadline=(Get-Date).AddSeconds(150); $lastSync=Get-Date
  $left=@($late)
  while($left.Count -gt 0 -and (Get-Date) -lt $deadline){
    $next=@()
    foreach($p in $left){ if(In-Outbox $p[1]){ $next+=,$p } else { Say ('SENT|'+$p[0]+'|late'); Log ('id='+$p[0]+' ушло позже') } }
    $left=$next
    if($left.Count -gt 0){ if(((Get-Date)-$lastSync).TotalSeconds -gt 10){ Sync-All; $lastSync=Get-Date }; Start-Sleep -Seconds 2 }
  }
  foreach($p in $left){ Say ('STUCK|'+$p[0]); Log ('id='+$p[0]+' так и осталось в «Исходящих»') }
}
Get-EventSubscriber -ErrorAction SilentlyContinue | Unregister-Event -ErrorAction SilentlyContinue
Say 'DONE'
