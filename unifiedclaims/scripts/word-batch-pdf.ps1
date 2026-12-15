param([string]$JobFile)
# Пакетное преобразование Word -> PDF: Word запускается ОДИН раз на всю партию.
# Вход: JSON (UTF-8) { items: [ { id, docx, pdf } ] }
# Выход (построчно): OK|id|pdf, ERROR|id|текст, FATAL|текст (Word недоступен), DONE
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference='Stop'
function Say([string]$s){ [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
function Clean([string]$s){ return ($s -replace '[\r\n|]+',' ').Trim() }
$job = Get-Content -LiteralPath $JobFile -Raw -Encoding UTF8 | ConvertFrom-Json
$items = @($job.items)
$word=$null
function Start-Word {
  $w=New-Object -ComObject Word.Application
  $w.Visible=$false
  $w.DisplayAlerts=0          # без скрытых диалогов: иначе Word «зависает»
  try { $w.AutomationSecurity=3 } catch {}   # макросы в документах не запускаем
  try { $w.ScreenUpdating=$false } catch {}
  return $w
}
function Stop-Word($w){
  if($w){ try { $w.Quit([ref]$false) } catch { try { $w.Quit() } catch {} }; try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($w) } catch {} }
}
try { $word = Start-Word }
catch { Say ('FATAL|Не удалось запустить Word через COM: ' + (Clean $_.Exception.Message)); Say 'DONE'; exit 0 }
try {
  foreach($it in $items){
    $id=[string]$it.id; $doc=$null
    for($attempt=1; $attempt -le 2; $attempt++){
      try {
        $in=(Resolve-Path -LiteralPath ([string]$it.docx)).Path
        $out=[System.IO.Path]::GetFullPath([string]$it.pdf)
        if(Test-Path -LiteralPath $out){ Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue }
        # Open(FileName, ConfirmConversions, ReadOnly, AddToRecentFiles)
        $doc=$word.Documents.Open($in,$false,$true,$false)
        $doc.ExportAsFixedFormat($out,17)
        if(-not (Test-Path -LiteralPath $out)){ throw 'Word не создал файл PDF' }
        Say ('OK|'+$id+'|'+$out)
        break
      } catch {
        $msg=Clean $_.Exception.Message
        if($attempt -eq 1){
          # Word мог «упасть» на предыдущем документе — перезапускаем один раз и повторяем этот же файл
          if($doc){ try { $doc.Close([ref]$false) } catch {} ; $doc=$null }
          Stop-Word $word; $word=$null
          try { $word=Start-Word } catch { Say ('ERROR|'+$id+'|'+$msg); break }
        } else { Say ('ERROR|'+$id+'|'+$msg) }
      } finally {
        if($doc){ try { $doc.Close([ref]$false) } catch {}; try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($doc) } catch {}; $doc=$null }
      }
    }
  }
} finally { Stop-Word $word }
Say 'DONE'
