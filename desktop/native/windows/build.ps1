[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    throw 'Install the .NET 10 SDK, then rerun this script.'
}
$project = Join-Path $PSScriptRoot 'DeskFlow.NativeHost.csproj'
$tests = Join-Path $PSScriptRoot 'tests\NativeHost.Tests.csproj'
$output = Join-Path $PSScriptRoot 'publish'

& dotnet run --project $tests --configuration Release
if ($LASTEXITCODE -ne 0) { throw 'Native protocol/layout tests failed.' }
& dotnet publish $project --configuration Release --runtime win-x64 --self-contained true `
    --output $output -p:DebugType=None -p:DebugSymbols=false
if ($LASTEXITCODE -ne 0) { throw 'Windows native-host publish failed.' }
Write-Host "Built self-contained Windows x64 host: $output"
Write-Host 'No service has been installed. This is a developer payload, not a user installer.'
Write-Host 'Publisher signing and npm run dist:win are required to create a supported Windows installer.'
