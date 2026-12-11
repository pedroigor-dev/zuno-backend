$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$envFile = Join-Path $repo '.env.preview'
if (-not (Test-Path -LiteralPath $envFile)) { throw 'Crie .env.preview conforme deploy/PREVIEW.md.' }
$settings = @{}
Get-Content -LiteralPath $envFile | ForEach-Object {
    if ($_ -match '^([A-Z_]+)=(.*)$') { $settings[$matches[1]] = $matches[2].Trim() }
}
foreach ($key in @('PUBLIC_WEB_URL','PREVIEW_DB_PASSWORD','GITHUB_CLIENT_ID','GITHUB_CLIENT_SECRET','METERED_DOMAIN','METERED_CREDENTIAL_API_KEY','METERED_CREDENTIAL_EXPIRES_AT')) {
    if (-not $settings[$key]) { throw "Preencha $key em .env.preview. Não envie o valor no chat." }
}
if ($settings['PUBLIC_WEB_URL'] -notmatch '^https://[a-z0-9-]+\.trycloudflare\.com$') { throw 'Use a URL HTTPS atual do túnel, sem barra final.' }
if ($settings['PREVIEW_DB_PASSWORD'].Length -lt 32 -or $settings['PREVIEW_DB_PASSWORD'] -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Use senha aleatória do banco com 32+ caracteres alfanuméricos, _ ou -.' }
$expiry = [DateTimeOffset]::Parse($settings['METERED_CREDENTIAL_EXPIRES_AT'])
if ($expiry -le [DateTimeOffset]::UtcNow.AddMinutes(1) -or $expiry -gt [DateTimeOffset]::UtcNow.AddHours(48)) { throw 'Configure validade TURN entre um minuto e 48 horas no futuro.' }
Push-Location $repo
try {
    docker compose --env-file .env.preview -f deploy/preview.compose.yaml --profile authenticated up -d --build
    if ($LASTEXITCODE -ne 0) { throw 'Falha ao iniciar a prévia.' }
    Write-Host "Prévia iniciada: $($settings['PUBLIC_WEB_URL']). Verifique o login e a voz antes de convidar amigos."
} finally { Pop-Location }
