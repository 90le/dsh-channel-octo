import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import {
  applyEcoToWorkspace,
  checkOctoCliUpdate,
  clearEcoCliCache,
  compareSemver,
  detectOctoCli,
  ensureBinInPath,
  extractTarGzSingleFile,
  generateEcoAgentsSnippet,
  generateEcoSkillSnippet,
  installOctoCli,
  OCTO_CLI_DOMAINS,
} from '../src/infra/eco/index.ts'

function buildTar(entries) {
  const blocks = []
  for (const entry of entries) {
    const data = Buffer.from(entry.content ?? '')
    const header = Buffer.alloc(512, 0)
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)))
    header.write('0000755\0', 100)
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
    header[156] = (entry.typeFlag ?? '0').charCodeAt(0)
    header.write('ustar\0', 257)
    header.write('00', 263)
    header.write('        ', 148)
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(header)
    if (data.length) {
      blocks.push(data)
      const rem = data.length % 512
      if (rem) blocks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

test('detectOctoCli probes without shell, sanitizes command, and caches for 60s', () => {
  clearEcoCliCache()
  assert.throws(() => detectOctoCli({ command: 'octo-cli; rm -rf /' }), /invalid_octo_cli_command/)

  let calls = 0
  const status = detectOctoCli({
    exec: (cmd, args) => {
      calls++
      assert.equal(cmd, 'octo-cli')
      assert.deepEqual(args, ['version'])
      return '{"data":{"version":"v1.2.3"}}'
    },
  })
  assert.equal(status.available, true)
  assert.equal(status.version, '1.2.3')
  assert.equal(status.domains.length, OCTO_CLI_DOMAINS.length)
  assert.equal(calls, 1)

  // Missing binary returns clean unavailable status
  const missing = detectOctoCli({
    exec: () => {
      const err = new Error('not found')
      err.code = 'ENOENT'
      throw err
    },
  })
  assert.equal(missing.available, false)
  assert.equal(missing.reason, 'binary_not_found')
})

test('installOctoCli verifies HTTPS origin, redirects, SHA-256 checksum, and zip-slip guards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-eco-test-'))
  try {
    const binName = process.platform === 'win32' ? 'octo-cli.exe' : 'octo-cli'
    const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const cpu = process.arch === 'x64' ? 'amd64' : 'arm64'
    const archiveName = `octo-cli_2.1.0_${os}_${cpu}.tar.gz`

    const goodArchive = gzipSync(buildTar([{ name: `pkg/${binName}`, content: '#!/bin/sh\necho 2.1.0\n' }]))
    const goodHash = createHash('sha256').update(goodArchive).digest('hex')
    const releaseJson = JSON.stringify({
      tag_name: 'v2.1.0',
      html_url: 'https://github.com/Mininglamp-OSS/octo-cli/releases/tag/v2.1.0',
      assets: [
        { name: archiveName, browser_download_url: `https://github.com/Mininglamp-OSS/octo-cli/releases/download/v2.1.0/${archiveName}` },
        { name: 'checksums.txt', browser_download_url: 'https://github.com/Mininglamp-OSS/octo-cli/releases/download/v2.1.0/checksums.txt' },
      ],
    })

    // 1. Happy path with checksum match
    const res = await installOctoCli({
      binDir: dir,
      exec: () => 'octo-cli version 2.1.0',
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes('api.github.com')) return new Response(releaseJson, { status: 200 })
        if (u.endsWith('checksums.txt')) return new Response(`${goodHash}  ${archiveName}\n`, { status: 200 })
        return new Response(goodArchive, { status: 200 })
      },
    })
    assert.equal(res.ok, true)
    assert.equal(res.installedVersion, '2.1.0')
    assert.equal(res.managed, true)

    // 2. Checksum mismatch rejected
    await assert.rejects(
      () => installOctoCli({
        binDir: dir,
        exec: () => '2.1.0',
        fetchImpl: async (url) => {
          const u = String(url)
          if (u.includes('api.github.com')) return new Response(releaseJson, { status: 200 })
          if (u.endsWith('checksums.txt')) return new Response(`${'0'.repeat(64)}  ${archiveName}\n`, { status: 200 })
          return new Response(goodArchive, { status: 200 })
        },
      }),
      /checksum_mismatch/,
    )

    // 3. Untrusted redirect hop blocked
    await assert.rejects(
      () => installOctoCli({
        binDir: dir,
        exec: () => '2.1.0',
        fetchImpl: async () => new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/release.json' },
        }),
      }),
      /untrusted_download_origin/,
    )

    // 4. Zip-slip & symlink entries blocked
    const zipSlip = gzipSync(buildTar([{ name: '../evil.sh', content: 'bad' }]))
    assert.throws(() => extractTarGzSingleFile(zipSlip, binName), /unsafe_archive_entry/)

    const symlinkTar = gzipSync(buildTar([{ name: binName, content: '', typeFlag: '2' }]))
    assert.throws(() => extractTarGzSingleFile(symlinkTar, binName), /unsafe_archive_entry/)

    // 5. Update check & semver compare
    assert.equal(compareSemver('2.1.0', '2.0.9'), 1)
    assert.equal(compareSemver('1.0.0', '1.0.0'), 0)
    const upd = await checkOctoCliUpdate({
      currentVersion: '1.0.0',
      fetchImpl: async () => new Response(releaseJson, { status: 200 }),
    })
    assert.equal(upd.updateAvailable, true)
    assert.equal(upd.latestVersion, '2.1.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('applyEcoToWorkspace atomically manages AGENTS.md block and ensureBinInPath blocks injection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-eco-ws-'))
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '# Project Rules\n\nKeep code clean.\n', 'utf8')
    const first = applyEcoToWorkspace(dir, { available: true, version: '1.5.0', includeDomains: ['docs', 'drive'] })
    assert.equal(first.ok, true)
    const afterFirst = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.ok(afterFirst.includes('# Project Rules'))
    assert.ok(afterFirst.includes('<!-- dsh-octo-cli:start -->'))
    assert.ok(afterFirst.includes('v1.5.0'))
    assert.ok(afterFirst.includes('octo-docs'))
    assert.equal(afterFirst.includes('octo-mail'), false)

    // Idempotent replacement
    applyEcoToWorkspace(dir, { available: true, version: '2.0.0' })
    const afterSecond = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.equal((afterSecond.match(/<!-- dsh-octo-cli:start -->/g) ?? []).length, 1)
    assert.ok(afterSecond.includes('v2.0.0'))

    const skill = generateEcoSkillSnippet({ command: 'octo-cli', includeDomains: ['loop'] })
    assert.ok(skill.includes('name: octo-ecosystem'))
    assert.ok(skill.includes('octo-loop'))
    const agents = generateEcoAgentsSnippet({ available: false })
    assert.ok(agents.includes('not detected'))

    // PATH injection rejected
    const sep = process.platform === 'win32' ? ';' : ':'
    assert.throws(() => ensureBinInPath(join(dir, `bad${sep}injected`)), /invalid_bin_dir/)
    assert.equal(ensureBinInPath('relative/dir'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
