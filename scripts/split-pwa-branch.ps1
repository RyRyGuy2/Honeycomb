# Run from a normal PowerShell terminal: .\scripts\split-pwa-branch.ps1
# This script preserves the PWA before reverting it from dev. It never force-pushes.
$ErrorActionPreference = 'Stop'

function Invoke-CheckedGit {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]] $GitArguments)
    & git @GitArguments
    if ($LASTEXITCODE -ne 0) {
        throw "Git failed: git $($GitArguments -join ' '). Work is preserved; inspect git status before continuing."
    }
}

$repoPath = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $repoPath
try {
    $expectedHead = '9734ebd7acc9e2f76134a2a6f7130dc50921c99d'
    $baseline = 'a92bbe6390408aa52cd5abd29eb8d679a102495e'
    $featureBranch = 'feature/pwa-remote-access'
    $branch = Invoke-CheckedGit branch --show-current
    $head = Invoke-CheckedGit rev-parse HEAD
    if ($branch -ne 'dev' -or $head -ne $expectedHead) {
        throw 'The checkout changed since this split was prepared. Stop and recheck the PWA commits before running it.'
    }
    $remote = Invoke-CheckedGit remote get-url origin
    if ($remote -ne 'https://github.com/RyRyGuy2/Honeycomb.git') {
        throw 'The origin remote is not the approved RyRyGuy2/Honeycomb repository.'
    }

    $pwaFiles = @(
        'docs/remote-access.md', 'package.json', 'pwa/src/app.ts',
        'src/main/index.ts', 'src/main/preload.cts',
        'src/renderer/app.ts', 'src/renderer/index.html',
        'src/service/remote-access.ts', 'src/service/remote-devices.ts',
        'src/service/remote-websocket.ts', 'src/shared/contracts.ts',
        'test/remote-local.test.mjs', 'test/remote-pairing-ui.test.mjs',
        'scripts/split-pwa-branch.ps1'
    )
    $changed = @(
        Invoke-CheckedGit diff --name-only HEAD
        Invoke-CheckedGit ls-files --others --exclude-standard
    ) | Sort-Object -Unique
    $unrelated = @($changed | Where-Object { $_ -notin $pwaFiles })
    if ($unrelated.Count) {
        throw "Unrelated changes detected. Nothing was moved: $($unrelated -join ', ')"
    }
    $remoteDev = Invoke-CheckedGit ls-remote --heads origin refs/heads/dev
    if (-not $remoteDev -or ($remoteDev -split '\s+')[0] -ne $expectedHead) {
        throw 'Remote dev changed. Stop and recheck it before moving any PWA code.'
    }
    $existingRemoteBranch = Invoke-CheckedGit ls-remote --heads origin "refs/heads/$featureBranch"
    if ($existingRemoteBranch) { throw "$featureBranch already exists remotely. Stop rather than overwrite it." }

    Invoke-CheckedGit switch -c $featureBranch
    Invoke-CheckedGit add -- @pwaFiles
    Invoke-CheckedGit commit -m 'Preserve PWA localhost testing and pairing fixes on its feature branch'
    # Preserve the feature remotely before removing anything from dev.
    Invoke-CheckedGit push --set-upstream origin $featureBranch

    Invoke-CheckedGit switch dev
    # Normal revert commits retain history and preserve the earlier workflow/parallelism tree.
    Invoke-CheckedGit revert --no-edit $expectedHead db3cf1e076d74bfc8d98b925f3292d640e7618c8
    Invoke-CheckedGit diff --exit-code $baseline HEAD --
    Invoke-CheckedGit push origin dev
    Write-Host 'Done: PWA and all local fixes are on feature/pwa-remote-access. dev is back to the pre-PWA workflow/parallelism code.'
} finally {
    Pop-Location
}
