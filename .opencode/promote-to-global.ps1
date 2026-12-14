<#
.SYNOPSIS
  Optional future promotion: copy this project's agents/skills to the global
  OpenCode config (~/.config/opencode/). Project-local use needs NO promotion.
  Run with -WhatIf to preview. Writes only after explicit confirmation.
#>
param([switch]$WhatIf)
$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$dstAgents = Join-Path $env:USERPROFILE '.config\opencode\agents'
$dstSkills = Join-Path $env:USERPROFILE '.config\opencode\skills'
$files = @()
$files += Get-ChildItem (Join-Path $src 'agents\*.md')
$files += Get-ChildItem (Join-Path $src 'skills') -Recurse -Filter 'SKILL.md'
"Would promote $($files.Count) file(s) to global OpenCode config:"
$files | ForEach-Object { "  $($_.FullName)  ->  global" }
if ($WhatIf) { 'Dry run only. Re-run without -WhatIf to proceed.'; return }
$answer = Read-Host 'Type PROMOTE to copy to global config (writes to your user profile)'
if ($answer -ne 'PROMOTE') { 'Aborted.'; return }
New-Item -ItemType Directory -Force $dstAgents, $dstSkills | Out-Null
Copy-Item (Join-Path $src 'agents\*.md') $dstAgents -Force
Copy-Item (Join-Path $src 'skills\*') $dstSkills -Recurse -Force
"Promoted $($files.Count) file(s) to $dstAgents and $dstSkills"
