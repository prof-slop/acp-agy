#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const targetPath = path.join(pluginsDir, 'acp-agy');

execFileSync(process.execPath, [path.join(repoRoot, 'build.mjs')], { stdio: 'inherit' });

mkdirSync(pluginsDir, { recursive: true });

if (existsSync(targetPath)) {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    const existing = readlinkSync(targetPath);
    if (path.resolve(existing) === repoRoot) {
      console.log(`Plugin already linked at ${targetPath} -> ${repoRoot}`);
      process.exit(0);
    }
    unlinkSync(targetPath);
  } else {
    console.error(`Refusing to overwrite non-symlink directory at ${targetPath}. Remove or move it manually first.`);
    process.exit(1);
  }
}

symlinkSync(repoRoot, targetPath, 'dir');
console.log(`Linked plugin: ${targetPath} -> ${repoRoot}`);
