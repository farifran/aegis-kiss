#!/usr/bin/env node
// Tarball local com identidade (auditoria de instalação 2026-12-31):
// carimba lib/lib/build_info.json (commit + dirty) dentro do tarball,
// nomeia o arquivo com o commit e gera .sha256 ao lado. Árvore suja gera
// sufixo -dirty — identidade nunca finge ser o commit limpo. Nada é
// publicado; o arquivo é para instalar localmente.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { checksumLine, resolvePackageIdentity, tarballName } from '../lib/lib/package_identity.mjs';

const root = resolve(import.meta.dirname, '..');
const identity = resolvePackageIdentity(root);
const target = tarballName(identity);
if (existsSync(resolve(root, target))) {
  process.stderr.write(`Recusado: ${target} já existe (não sobrescrevo tarball/checksum anteriores).\n`);
  process.exit(1);
}
const buildInfoPath = resolve(root, 'lib/lib/build_info.json');
const originalBuildInfo = readFileSync(buildInfoPath, 'utf8');
let packed;
try {
  writeFileSync(buildInfoPath, `${JSON.stringify({ commit: identity.commit, dirty: identity.dirty })}\n`);
  packed = JSON.parse(execFileSync('npm', ['pack', '--json'], { cwd: root, encoding: 'utf8' }))[0];
} finally {
  writeFileSync(buildInfoPath, originalBuildInfo);
}
if (packed.filename !== target) renameSync(resolve(root, packed.filename), resolve(root, target));
const sha256 = createHash('sha256').update(readFileSync(resolve(root, target))).digest('hex');
writeFileSync(resolve(root, `${target}.sha256`), checksumLine(sha256, target));
process.stdout.write(`${target}\nsha256 ${sha256}\n`);
if (identity.dirty) process.stderr.write('AVISO: árvore suja — tarball marcado -dirty, não é o commit limpo.\n');
process.stdout.write(`Instalar: npm i -D ./${target} && npx aegis init --yes --detector <modelo> --robot <modelo>\n`);
process.stdout.write(`Conferir: sha256sum -c ${target}.sha256 && npx aegis --version\n`);
