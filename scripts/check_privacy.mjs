#!/usr/bin/env node
/**
 * Проверка репозитория и git-истории на отсутствие персональных данных,
 * локальных путей пользователя, секретов, токенов и посторонних удалённых адресов.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.mjs',
  '.js',
  '.json',
  '.html',
  '.css',
  '.py',
  '.yml',
  '.yaml',
  '.gitignore',
]);

const SKIP_DIRS = new Set(['.git', 'node_modules', '.tmp']);

const SECRET_PATTERNS = [
  { name: 'Google API Key', regex: /AIza[0-9A-Za-z_-]{35}/g },
  { name: 'OpenAI / Secret Key', regex: /\bsk-(?:proj-|live-|test-)?[0-9A-Za-z]{20,}\b/g },
  { name: 'GitHub Token', regex: /\bgh[pousr]_[0-9A-Za-z]{20,}\b/g },
  { name: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'Private Key Block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'Slack Token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'Bearer Token', regex: /Bearer\s+[A-Za-z0-9\-._~+/]{24,}/g },
];

const ALLOWED_EMAIL_DOMAINS = new Set(['example.invalid', 'example.com']);
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function buildPersonalPatterns() {
  const user = os.userInfo().username;
  const homeDir = os.homedir();
  const patterns = [];

  if (homeDir && homeDir.length > 3) {
    patterns.push({ name: 'Домашний путь ОС', literal: homeDir });
  }
  if (user && user.length >= 3 && !['root', 'node', 'user', 'app'].includes(user)) {
    patterns.push({ name: 'Имя пользователя ОС', regex: new RegExp(`\\b${user}\\b`, 'i') });
    patterns.push({ name: 'Путь /home/<user>', literal: `/home/${user}` });
  }
  return patterns;
}

async function collectFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function scanTextContent(label, text, personalPatterns, findings) {
  for (const sp of SECRET_PATTERNS) {
    const matches = text.match(sp.regex);
    if (matches) {
      findings.push(`${label}: найден паттерн секрета (${sp.name})`);
    }
  }

  for (const pp of personalPatterns) {
    if (pp.literal && text.includes(pp.literal)) {
      findings.push(`${label}: найдена чувствительная строка (${pp.name})`);
    }
    if (pp.regex && pp.regex.test(text)) {
      findings.push(`${label}: найдено упоминание (${pp.name})`);
    }
  }

  const emails = text.match(EMAIL_REGEX) || [];
  for (const email of emails) {
    const domain = email.split('@')[1]?.toLowerCase();
    if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
      findings.push(`${label}: найден сторонний email (${email})`);
    }
  }
}

function inspectPngTextChunks(filePath, buf, personalPatterns, findings) {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(pngSig)) {
    findings.push(`${filePath}: повреждена сигнатура PNG`);
    return;
  }
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const txt = data.toString('utf8');
      scanTextContent(`${filePath} [PNG ${type}]`, txt, personalPatterns, findings);
    }
    offset += 12 + len;
    if (type === 'IEND') break;
  }
}

function runGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

async function main() {
  const findings = [];
  const personalPatterns = buildPersonalPatterns();
  const files = await collectFiles(ROOT_DIR);

  for (const fullPath of files) {
    const relPath = path.relative(ROOT_DIR, fullPath);
    const ext = path.extname(fullPath).toLowerCase() || path.basename(fullPath);

    if (ext === '.png') {
      const buf = await fs.readFile(fullPath);
      inspectPngTextChunks(relPath, buf, personalPatterns, findings);
      continue;
    }

    if (TEXT_EXTENSIONS.has(ext) || path.basename(fullPath) === '.gitignore') {
      const text = await fs.readFile(fullPath, 'utf8');
      scanTextContent(relPath, text, personalPatterns, findings);
    }
  }

  // Проверка git-конфигурации и существующих коммитов
  const remoteOut = runGit(['remote', '-v']);
  if (remoteOut) {
    findings.push(`git remote не должен быть задан: ${remoteOut}`);
  }

  const localName = runGit(['config', '--local', 'user.name']);
  const localEmail = runGit(['config', '--local', 'user.email']);
  if (localName) scanTextContent('git config user.name', localName, personalPatterns, findings);
  if (localEmail) scanTextContent('git config user.email', localEmail, personalPatterns, findings);

  const hasCommits = runGit(['rev-parse', '--verify', 'HEAD']);
  if (hasCommits) {
    const authors = runGit(['log', '--format=%an <%ae>']);
    if (authors) scanTextContent('git log authors', authors, personalPatterns, findings);
    const diffText = runGit(['log', '-p']);
    if (diffText) scanTextContent('git log -p', diffText, personalPatterns, findings);
  }

  if (findings.length > 0) {
    console.error('PRIVACY_CHECK_FAILED:');
    for (const f of findings) {
      console.error(' -', f);
    }
    process.exit(1);
  }

  console.log(
    JSON.stringify({
      status: 'PRIVACY_OK',
      scannedFiles: files.length,
      gitCommitsPresent: Boolean(hasCommits),
      remoteConfigured: Boolean(remoteOut),
    })
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
