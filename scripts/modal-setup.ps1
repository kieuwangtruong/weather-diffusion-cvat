# Set up and deploy the backend on your own Modal account (docs/MODAL.md).
#   .\scripts\modal-setup.ps1 -Profile kieuwangtruong -Origins "http://localhost:3000" -Gpu A10
# Every Modal command runs with -Profile, never with the profile that happens to be active.
param(
    [Parameter(Mandatory = $true)][string]$Profile,
    [string]$Origins = "http://localhost:3000",
    [string]$CvatUrl = "https://app.cvat.ai",
    [string]$Gpu = "A10"
)
$ErrorActionPreference = "Stop"
$env:PYTHONIOENCODING = "utf-8"

function Invoke-Modal {
    & modal @args
    if ($LASTEXITCODE -ne 0) { throw "modal $($args[0]) $($args[1]) failed" }
}

$config = Join-Path $HOME ".modal.toml"
$known = (Test-Path $config) -and (Select-String -Path $config -SimpleMatch "[$Profile]" -Quiet)
if (-not $known) {
    Write-Host "Opening the browser: sign up or log in with YOUR Modal account."
    Invoke-Modal token new --profile $Profile --no-activate
}

$env:MODAL_PROFILE = $Profile
$env:WEATHER_GPU = $Gpu
Write-Host "Modal account used from here on:"
Invoke-Modal token info
if ((Read-Host "Deploy to this workspace? (y/n)") -ne "y") { exit 1 }

Push-Location (Join-Path $PSScriptRoot "..\backend")
try {
    Invoke-Modal secret create weather-diffusion "ALLOWED_ORIGINS=$Origins" "CVAT_URL=$CvatUrl" --force
    Invoke-Modal run modal_app.py::prefetch
    Invoke-Modal deploy modal_app.py
}
finally { Pop-Location }
Write-Host "Put the two URLs above in frontend/.env.local (VITE_API_URL, VITE_CVAT_API_URL)."
