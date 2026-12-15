param([string]$InputDocx,[string]$OutputPdf)
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference='Stop'
$word=$null;$doc=$null
try {
 $word=New-Object -ComObject Word.Application
 $word.Visible=$false
 $word.DisplayAlerts=0   # без скрытых диалогов: иначе Word «зависает» и очередь PDF встаёт
 # -LiteralPath: имена с символами [ ] в Resolve-Path трактуются как маска и файл «не находится»
 $doc=$word.Documents.Open((Resolve-Path -LiteralPath $InputDocx).Path,$false,$true)
 $out=[System.IO.Path]::GetFullPath($OutputPdf)
 $doc.ExportAsFixedFormat($out,17)
 Write-Output $out
} finally {
 if($doc){ try { $doc.Close($false) } catch {}; try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($doc) } catch {} }
 if($word){ try { $word.Quit() } catch {}; try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($word) } catch {} }
}
