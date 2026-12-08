#Requires -Version 5.1
<#
.SYNOPSIS
Builds a Famalth Lynx x64 MSIX for Microsoft Store submission.

.DESCRIPTION
On the first run, enter the three exact values from Partner Center > Product
identity. They are saved next to the MSIX for future runs. If updating an
existing MSIX, also pass -ApplicationId if its manifest uses a different ID.
Increase AppVersion in famalthlynx_fsetup.iss (or pass -Version) before each
Store update. The package uses the Flutter release and keeps its local
configuration in user storage. The separate Inno Setup installer still serves
installations outside the Store.

.EXAMPLE
.\installer\Build-FamalthLynxMsix.ps1

.EXAMPLE
.\installer\Build-FamalthLynxMsix.ps1 -Version 1.1.33

.PARAMETER SkipBuild
Packages the existing Windows release. Use only after building the intended
release yourself.
#>
[CmdletBinding()]
param(
    [string]$PackageName,
    [string]$Publisher,
    [string]$PublisherDisplayName,
    [string]$ApplicationId,
    [string]$Version,
    [string]$OutputDirectory = (Join-Path $PSScriptRoot 'Output'),
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$setup = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'famalthlynx_fsetup.iss')
$baseName = [regex]::Match($setup, '(?m)^OutputBaseFilename=([\w.-]+)\s*$').Groups[1].Value
if (!$baseName) { throw 'OutputBaseFilename is missing from famalthlynx_fsetup.iss.' }
if (!$Version) {
    $Version = [regex]::Match($setup, '(?m)^AppVersion=(\d+\.\d+\.\d+(?:\.0)?)\s*$').Groups[1].Value
}
if ($Version -notmatch '^[1-9]\d{0,4}\.\d{1,5}\.\d{1,5}(?:\.0)?$' -or
    @($Version.Split('.') | Where-Object { [int]$_ -gt 65535 }).Count -gt 0) {
    throw 'Set a Store version such as 1.1.33 or 1.1.33.0. The fourth component must be zero.'
}
$buildName = ($Version.Split('.') | Select-Object -First 3 | ForEach-Object { [int]$_ }) -join '.'
$packageVersion = "$buildName.0"

$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$destination = Join-Path $output "${baseName}_${packageVersion}_x64.msix"
$identityFile = Join-Path $output 'FamalthLynx.store.json'
if (Test-Path -LiteralPath $destination) {
    throw "The package already exists at $destination. Use a higher version for the next Store update."
}

$identity = @{}
if (Test-Path -LiteralPath $identityFile) {
    $saved = Get-Content -Raw -LiteralPath $identityFile | ConvertFrom-Json
    foreach ($property in $saved.PSObject.Properties) { $identity[$property.Name] = $property.Value }
}
if (!$PackageName) { $PackageName = $identity['PackageName'] }
if (!$Publisher) { $Publisher = $identity['Publisher'] }
if (!$PublisherDisplayName) { $PublisherDisplayName = $identity['PublisherDisplayName'] }
if (!$ApplicationId) { $ApplicationId = $identity['ApplicationId'] }
if (!$PackageName) { $PackageName = Read-Host 'Partner Center Package/Identity/Name' }
if (!$Publisher) { $Publisher = Read-Host 'Partner Center Package/Identity/Publisher (including CN=)' }
if (!$PublisherDisplayName) { $PublisherDisplayName = Read-Host 'Partner Center Publisher display name' }
if (!$ApplicationId) { $ApplicationId = 'FamalthLynx' }
if ($PackageName -notmatch '^[A-Za-z0-9.-]{3,50}$' -or $Publisher -notmatch '^CN=\S' -or
    [string]::IsNullOrWhiteSpace($PublisherDisplayName) -or
    $ApplicationId -notmatch '^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$' -or $ApplicationId.Length -gt 64) {
    throw 'Enter the exact Package Name and Publisher values from Partner Center and a valid Application ID.'
}

$makeAppxCommand = Get-Command MakeAppx.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$makeAppx = if ($makeAppxCommand) { $makeAppxCommand.Source } else {
    $sdkBin = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    Get-ChildItem -LiteralPath $sdkBin -Directory -ErrorAction SilentlyContinue |
        Where-Object Name -Match '^\d+\.\d+\.\d+\.\d+$' |
        Sort-Object { [version]$_.Name } -Descending |
        ForEach-Object { Join-Path $_.FullName 'x64\MakeAppx.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
}
if (!$makeAppx) { throw 'Install the Windows SDK with MakeAppx.exe, then run this script again.' }

if (!$SkipBuild) {
    $hostArchitecture = if ($env:PROCESSOR_ARCHITEW6432) {
        $env:PROCESSOR_ARCHITEW6432
    } else {
        $env:PROCESSOR_ARCHITECTURE
    }
    if ($hostArchitecture -ne 'AMD64') {
        throw 'Build the x64 Flutter release on an x64 Windows host, or use -SkipBuild with an existing x64 release.'
    }
    $flutter = Get-Command flutter -ErrorAction Stop
    Push-Location -LiteralPath $repo
    try {
        & $flutter build windows --release --build-name $buildName --build-number 0
        if ($LASTEXITCODE -ne 0) { throw "Flutter Windows build failed (exit $LASTEXITCODE)." }
    } finally {
        Pop-Location
    }
}

$release = Join-Path $repo 'build\windows\x64\runner\Release'
foreach ($file in @('FamalthLynx.exe', 'flutter_windows.dll', 'data\app.so', 'data\icudtl.dat')) {
    if (!(Test-Path -LiteralPath (Join-Path $release $file) -PathType Leaf)) {
        throw "Required Windows release file is missing: $file. Run the script without -SkipBuild."
    }
}
if (!$SkipBuild) {
    $exeVersion = (Get-Item -LiteralPath (Join-Path $release 'FamalthLynx.exe')).VersionInfo
    $actualVersion = '{0}.{1}.{2}.{3}' -f $exeVersion.FileMajorPart, $exeVersion.FileMinorPart,
        $exeVersion.FileBuildPart, $exeVersion.FilePrivatePart
    if ($actualVersion -ne $packageVersion) {
        throw "Expected Windows release $packageVersion, but FamalthLynx.exe is $actualVersion."
    }
}

Add-Type -AssemblyName System.Drawing
$null = New-Item -ItemType Directory -Path $output -Force
$work = Join-Path $output ('.msix-' + [guid]::NewGuid().ToString('N'))
$payload = Join-Path $work 'Payload'
$assets = Join-Path $payload 'StoreAssets'
$null = New-Item -ItemType Directory -Path $assets

try {
    Copy-Item -LiteralPath (Join-Path $release 'FamalthLynx.exe'), (Join-Path $release 'data') -Destination $payload -Recurse
    Get-ChildItem -LiteralPath $release -Filter '*.dll' -File | Copy-Item -Destination $payload
    $nativeAssets = Join-Path $release 'native_assets.json'
    if (Test-Path -LiteralPath $nativeAssets -PathType Leaf) {
        Copy-Item -LiteralPath $nativeAssets -Destination $payload
    }

    $icon = [Drawing.Icon]::new((Join-Path $repo 'windows\runner\resources\app_icon.ico'), 256, 256)
    try {
        $source = $icon.ToBitmap()
        try {
            foreach ($size in @(44, 50, 150)) {
                $logo = [Drawing.Bitmap]::new($size, $size)
                try {
                    $graphics = [Drawing.Graphics]::FromImage($logo)
                    try {
                        $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                        $graphics.DrawImage($source, 0, 0, $size, $size)
                        $logo.Save((Join-Path $assets "Logo$size.png"), [Drawing.Imaging.ImageFormat]::Png)
                    } finally { $graphics.Dispose() }
                } finally { $logo.Dispose() }
            }
        } finally { $source.Dispose() }
    } finally { $icon.Dispose() }

    $xmlPublisher = [Security.SecurityElement]::Escape($Publisher)
    $xmlDisplayName = [Security.SecurityElement]::Escape($PublisherDisplayName)
    @"
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
         xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
         xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
         IgnorableNamespaces="uap rescap">
  <Identity Name="$PackageName" Publisher="$xmlPublisher" Version="$packageVersion" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>Famalth Lynx</DisplayName>
    <PublisherDisplayName>$xmlDisplayName</PublisherDisplayName>
    <Logo>StoreAssets\Logo50.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.26100.0" />
    <PackageDependency Name="Microsoft.VCLibs.140.00.UWPDesktop" MinVersion="14.0.33728.0"
                       Publisher="CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US" />
  </Dependencies>
  <Resources><Resource Language="en-us" /></Resources>
  <Applications>
    <Application Id="$ApplicationId" Executable="FamalthLynx.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="Famalth Lynx" Description="Famalth Lynx POS"
                          Square150x150Logo="StoreAssets\Logo150.png" Square44x44Logo="StoreAssets\Logo44.png"
                          BackgroundColor="transparent" />
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust" /></Capabilities>
</Package>
"@ | Set-Content -LiteralPath (Join-Path $payload 'AppxManifest.xml') -Encoding utf8

    $temporaryPackage = Join-Path $work 'FamalthLynx.msix'
    & $makeAppx pack /d $payload /p $temporaryPackage /no
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $temporaryPackage -PathType Leaf)) {
        throw "MakeAppx failed (exit $LASTEXITCODE)."
    }
    [IO.File]::Move($temporaryPackage, $destination)

    @{
        PackageName = $PackageName
        Publisher = $Publisher
        PublisherDisplayName = $PublisherDisplayName
        ApplicationId = $ApplicationId
    } | ConvertTo-Json | Set-Content -LiteralPath $identityFile -Encoding utf8

    Write-Output "Upload in Partner Center: $destination"
} finally {
    $resolvedWork = (Resolve-Path -LiteralPath $work).ProviderPath
    if ($resolvedWork -eq $work -and (Split-Path -Parent $resolvedWork) -eq $output) {
        Remove-Item -LiteralPath $resolvedWork -Recurse -Force
    }
}
