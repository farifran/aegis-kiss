#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runLintPipeline } from '../lib/lib/lint_pipeline.mjs';

const root = resolve(process.argv[2] || '');
if (!root) {
  console.error('uso: node tools/ciclo-tipos-projeto.mjs <raiz-askesis> [--no-suite] [--out arquivo.json]');
  process.exit(1);
}
const suite = !process.argv.includes('--no-suite');
const outFlag = process.argv.indexOf('--out');
const outPath = outFlag >= 0 ? process.argv[outFlag + 1] : null;
const result = runLintPipeline({ root, suite });
const json = JSON.stringify(result, (k, v) => (k === 'out' || k === 'appOut' || k === 'testOut' || k === 'diagnostics' ? undefined : v), 2);
if (outPath) writeFileSync(outPath, json);
console.log(json);
process.exit(result.ok ? 0 : 1);
