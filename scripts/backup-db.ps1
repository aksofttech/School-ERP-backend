<#
.SYNOPSIS
  Automated Daily PostgreSQL Backup & Weekly Restore Drill Script for School ERP (Neon / Postgres).
.USAGE
  Set DATABASE_URL in environment or .env, then run via Windows Task Scheduler daily at 02:00 AM.
  Optional: .\backup-db.ps1 -VerifyRestore $true (weekly restore verification against a scratch database).
#>
param(
  [string]$BackupDir = "$PSScriptRoot\..\backups",
  [int]$RetentionDays = 14,
  [bool]$VerifyRestore = $false,
  [string]$RestoreTestDatabaseUrl = $env:RESTORE_TEST_DATABASE_URL
)

$ErrorActionPreference = "Stop"

if (-not $env:DATABASE_URL) {
  $envFile = "$PSScriptRoot\..\.env"
  if (Test-Path $envFile) {
    Get-Content $envFile | ForEach-Object {
      if ($_ -match "^DATABASE_URL=(.+)$") {
        $env:DATABASE_URL = $matches[1].Trim('"').Trim("'")
      }
    }
  }
}

if (-not $env:DATABASE_URL) {
  throw "DATABASE_URL is not configured. Aborting backup."
}

New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
$timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$dumpFile = Join-Path $BackupDir "school_erp_$timestamp.dump"

Write-Host "[BACKUP] Starting pg_dump -> $dumpFile"
pg_dump --format=custom --no-owner --no-acl --dbname="$env:DATABASE_URL" --file="$dumpFile"

if (-not (Test-Path $dumpFile) -or (Get-Item $dumpFile).Length -eq 0) {
  throw "Backup file was not created or is empty: $dumpFile"
}

$hash = (Get-FileHash -Path $dumpFile -Algorithm SHA256).Hash
Set-Content -Path "$dumpFile.sha256" -Value "$hash  $(Split-Path $dumpFile -Leaf)"
Write-Host "[BACKUP] Completed successfully. SHA256=$hash"

# Prune backups older than retention window
$cutoff = (Get-Date).AddDays(-$RetentionDays)
Get-ChildItem -Path $BackupDir -Filter "school_erp_*.dump*" | Where-Object { $_.LastWriteTime -lt $cutoff } | Remove-Item -Force

if ($VerifyRestore) {
  if (-not $RestoreTestDatabaseUrl) {
    Write-Warning "[RESTORE CHECK] RESTORE_TEST_DATABASE_URL is unset. Verifying dump archive integrity with pg_restore --list only."
    pg_restore --list "$dumpFile" | Out-Null
    Write-Host "[RESTORE CHECK] Archive manifest verified."
  } else {
    Write-Host "[RESTORE CHECK] Running weekly restore verification..."
    pg_restore --clean --if-exists --no-owner --no-acl --dbname="$RestoreTestDatabaseUrl" "$dumpFile"
    Write-Host "[RESTORE CHECK] Restore verification succeeded."
  }
}
