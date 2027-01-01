#!/usr/bin/env node
'use strict';
// Architecture ratchet for apiOpenArt. Mechanical rules only (regex over source files).
// It fails only on violations that are NOT in arch-baseline.json, so legacy code never blocks work,
// but nobody can add new violations.
//
//   node scripts/arch-check.cjs                    check (default)
//   node scripts/arch-check.cjs --report           list ALL current violations + cross-layer imports
//   node scripts/arch-check.cjs --init-baseline    create arch-baseline.json (once, human reviews counts)
//   node scripts/arch-check.cjs --shrink-baseline  lower the baseline after fixing violations (never raises)
//   node scripts/arch-check.cjs --seed-rule <ID>   seed initial baseline entries for a newly introduced rule
const fs = require('fs');
const path = require('path');
const ratchet = require('./lib/ratchet.cjs');

const ROOT = path.resolve(__dirname, '..');
const BASELINE = path.join(ROOT, 'arch-baseline.json');
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', 'dist', 'build', '.next', 'tests', 'test', '__tests__', 'scripts', 'docs', 'supabase', '.scratch']);
const CODE_DIRS = ['src', 'routes', 'controllers', 'middleware', 'lib', 'services', 'utils', 'config'];

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const isComment = (l) => /^\s*(\/\/|\/\*|\*)/.test(l);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(full, out);
    } else if (/\.(c|m)?js$/.test(e.name) && !/\.(test|spec)\.(c|m)?js$/.test(e.name)) {
      out.push(full);
    }
  }
  return out;
}

function loadFiles() {
  const seen = new Set();
  const files = [];
  for (const d of CODE_DIRS) {
    for (const f of walk(path.join(ROOT, d))) {
      if (seen.has(f)) continue;
      seen.add(f);
      const text = fs.readFileSync(f, 'utf8');
      files.push({ rel: rel(f), text, lines: text.split(/\r?\n/) });
    }
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function specifiers(file) {
  const out = [];
  const re = /(?:require\(\s*|import\(\s*|^\s*import\s+|(?:^\s*(?:import|export)\b[^\n'"]*|\})\s*from\s+)['"]([^'"]+)['"]/g;
  file.lines.forEach((line, i) => {
    if (isComment(line)) return;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(line))) out.push({ spec: m[1], line: i + 1, text: line });
  });
  return out;
}

function specifiersWithMultiline(file) {
  const specs = [...specifiers(file)];
  const seenLines = new Set(specs.map((s) => `${s.line}:${s.spec}`));
  const multilineRe = /(?:import|require)\s*\([ \t]*\r?\n\s*['"]([^'"]+)['"]/g;
  let mm;
  while ((mm = multilineRe.exec(file.text))) {
    const line = file.text.slice(0, mm.index).split(/\r?\n/).length;
    if (isComment(file.lines[line - 1] || '')) continue;
    const key = `${line}:${mm[1]}`;
    if (!seenLines.has(key)) {
      seenLines.add(key);
      specs.push({ spec: mm[1], line, text: mm[0].replace(/\s+/g, ' ') });
    }
  }
  return specs;
}

const LEGACY_NAMESPACES = new Set([
  'lib',
  'utils',
  'db',
  'queue',
  'infrastructure',
  'platform',
  'domain',
  'container.js',
]);

function isKnownSystem(name) {
  if (LEGACY_NAMESPACES.has(name)) return false;
  return true;
}

function loadExceptions() {
  const excPath = path.join(ROOT, 'scripts', 'arch-exceptions.json');
  if (!fs.existsSync(excPath)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(excPath, 'utf8'));
    return Array.isArray(data.exceptions) ? data.exceptions : [];
  } catch (err) {
    console.error(`Warning: failed to parse ${excPath}: ${err.message}`);
    return [];
  }
}

function isExempt(exceptions, ruleId, fRel, spec, targetRel) {
  if (!exceptions || !exceptions.length) return false;
  return exceptions.some((exc) => {
    if (exc.rule && exc.rule !== ruleId) return false;
    if (exc.from) {
      if (exc.from.startsWith('/') && exc.from.endsWith('/')) {
        const re = new RegExp(exc.from.slice(1, -1));
        if (!re.test(fRel)) return false;
      } else if (exc.from !== fRel) {
        return false;
      }
    }
    if (exc.specifierPattern) {
      const re = new RegExp(exc.specifierPattern);
      if (!re.test(spec)) return false;
    }
    if (exc.targetPattern && targetRel) {
      const re = new RegExp(exc.targetPattern);
      if (!re.test(targetRel)) return false;
    }
    return true;
  });
}

const NON_MODULE_INTERNAL_DIRS = new Set([
  'services',
  'controllers',
  'db',
  'storage',
  'ingestion',
  'workers',
  'middleware',
]);

function isSystemInternalDb(relPath) {
  if (/^src\/systems\/[^/]+\/internal\/db\//.test(relPath)) return true;
  const nested = relPath.match(/^src\/systems\/[^/]+\/internal\/([^/]+)\/db\//);
  return Boolean(nested && !NON_MODULE_INTERNAL_DIRS.has(nested[1]));
}

function isSystemInternalStorage(relPath) {
  if (/^src\/systems\/[^/]+\/internal\/storage\//.test(relPath)) return true;
  const nested = relPath.match(/^src\/systems\/[^/]+\/internal\/([^/]+)\/storage\//);
  return Boolean(nested && !NON_MODULE_INTERNAL_DIRS.has(nested[1]));
}

const WORKSPACE_MODULE_ALLOWLIST = {
  media: new Set([]),
  projects: new Set(['media']),
  folders: new Set(['media', 'projects']),
  characters: new Set(['media', 'projects']),
  elements: new Set(['media', 'projects']),
  assets: new Set(['media', 'projects', 'folders']),
  trash: new Set(['media', 'projects', 'assets']),
};

const WORKSPACE_LEAF_ROOT_FILES = new Set([
  'src/systems/workspace/internal/errors.js',
  'src/systems/workspace/internal/errors',
  'src/systems/workspace/internal/ownership.js',
  'src/systems/workspace/internal/ownership',
]);

const WORKSPACE_ROOT_AGGREGATOR_ALLOWED = new Set([
  ...WORKSPACE_LEAF_ROOT_FILES,
  'src/systems/workspace/internal/httpAuth.js',
  'src/systems/workspace/internal/httpAuth',
  'src/systems/workspace/internal/ownershipResolvers.js',
  'src/systems/workspace/internal/ownershipResolvers',
  'src/systems/workspace/internal/bootstrap.js',
  'src/systems/workspace/internal/bootstrap',
]);

function isWorkspaceModuleTools(targetRel) {
  const m = targetRel.match(/^src\/systems\/workspace\/internal\/([^/]+)\/tools(?:\.js)?$/);
  return Boolean(m && Object.prototype.hasOwnProperty.call(WORKSPACE_MODULE_ALLOWLIST, m[1]));
}

function isWorkspaceInternalViolation(fromRel, targetRel) {
  if (!fromRel || !targetRel) return false;
  if (!fromRel.startsWith('src/systems/workspace/')) return false;
  if (!targetRel.startsWith('src/systems/workspace/internal/')) return false;

  // 1. Peer module file: src/systems/workspace/internal/<mod>/**
  const fromModMatch = fromRel.match(/^src\/systems\/workspace\/internal\/([^/]+)\//);
  if (fromModMatch && Object.prototype.hasOwnProperty.call(WORKSPACE_MODULE_ALLOWLIST, fromModMatch[1])) {
    const fromMod = fromModMatch[1];

    // Check target under internal/<toMod>/... vs root file internal/<file>.js
    const toSubMatch = targetRel.match(/^src\/systems\/workspace\/internal\/([^/]+)\//);
    if (!toSubMatch) {
      // Root file inside internal/: peer modules may ONLY import leaf files (errors.js, ownership.js)
      return !WORKSPACE_LEAF_ROOT_FILES.has(targetRel);
    }

    const toMod = toSubMatch[1];
    if (toMod === fromMod) return false;
    if (!WORKSPACE_MODULE_ALLOWLIST[fromMod].has(toMod)) return true;

    // Allowed lower-layer sibling: ONLY internal/<toMod>/tools.js is permitted
    return targetRel !== `src/systems/workspace/internal/${toMod}/tools.js` &&
           targetRel !== `src/systems/workspace/internal/${toMod}/tools`;
  }

  // 2. Public HTTP gateway: public/api.js
  if (fromRel === 'src/systems/workspace/public/api.js') {
    if (
      targetRel === 'src/systems/workspace/internal/httpAuth.js' ||
      targetRel === 'src/systems/workspace/internal/httpAuth' ||
      WORKSPACE_LEAF_ROOT_FILES.has(targetRel)
    ) {
      return false;
    }
    if (isWorkspaceModuleTools(targetRel)) return false;
    if (/^src\/systems\/workspace\/internal\/([^/]+)\/(?:controllers|middleware)\//.test(targetRel)) return false;
    if (/^src\/systems\/workspace\/internal\/([^/]+)\/schemas(?:\.js)?$/.test(targetRel)) return false;
    return true;
  }

  // 3. Public tools gateway & root aggregators (public/tools.js, internal/bootstrap.js, internal/ownershipResolvers.js)
  if (
    fromRel === 'src/systems/workspace/public/tools.js' ||
    fromRel === 'src/systems/workspace/internal/bootstrap.js' ||
    fromRel === 'src/systems/workspace/internal/ownershipResolvers.js'
  ) {
    if (WORKSPACE_ROOT_AGGREGATOR_ALLOWED.has(targetRel)) return false;
    if (isWorkspaceModuleTools(targetRel)) return false;
    return true;
  }

  // 4. Leaf root files (internal/errors.js, internal/ownership.js, internal/httpAuth.js)
  if (
    WORKSPACE_LEAF_ROOT_FILES.has(fromRel) ||
    fromRel === 'src/systems/workspace/internal/httpAuth.js'
  ) {
    return !WORKSPACE_LEAF_ROOT_FILES.has(targetRel);
  }

  return false;
}

function checkRuleR10(f, exceptions = loadExceptions()) {
  const fromSysMatch = f.rel.match(/^src\/systems\/([^/]+)\//);
  const fromSys = fromSysMatch ? fromSysMatch[1] : null;

  const hits = [];
  const specs = specifiers(f);

  for (const s of specs) {
    let targetSys = null;
    let isDeep = false;
    let targetRel = null;

    const aliasMatch = s.spec.match(/^#([a-zA-Z0-9_-]+)(?:\/(.*))?$/);
    if (aliasMatch) {
      const aliasSys = aliasMatch[1];
      const subpath = aliasMatch[2] || '';
      if (isKnownSystem(aliasSys)) {
        targetSys = aliasSys;
        if (aliasSys === 'shared') {
          const isInternalDb = isSystemInternalDb(f.rel) || f.rel === 'lib/supabase.js';
          const isAllowedShared = subpath === '' || subpath === 'index' || subpath === 'index.js' ||
                                  (isInternalDb && subpath === 'db/supabase.js') ||
                                  (subpath === 'redis' && fromSys !== 'workflow-engine');
          if (!isAllowedShared && fromSys !== targetSys) {
            isDeep = true;
          }
        } else {
          // Two-Gateway Rule: only /api or /tools (or /api.js, /tools.js) allowed externally
          const isPublic = subpath === 'api' || subpath === 'tools' || subpath === 'api.js' || subpath === 'tools.js' ||
                           // Backward compatibility during migration for index
                           subpath === '' || subpath === 'index' || subpath === 'index.js';
          if (!isPublic && fromSys !== targetSys) {
            isDeep = true;
          } else if (fromSys === 'workspace' && targetSys === 'workspace' && subpath) {
            targetRel = `src/systems/workspace/${subpath}`;
            if (isWorkspaceInternalViolation(f.rel, targetRel)) {
              isDeep = true;
            }
          }
        }
      }
    } else {
      let resolved = null;
      if (s.spec.startsWith('.')) {
        const abs = path.resolve(ROOT, path.dirname(f.rel), s.spec);
        resolved = path.relative(ROOT, abs).split(path.sep).join('/');
      } else if (s.spec.startsWith('src/systems/')) {
        resolved = s.spec;
      }

      if (resolved && resolved.startsWith('src/systems/')) {
        targetRel = resolved;
        const sysRelMatch = resolved.match(/^src\/systems\/([^/]+)(?:\/(.*))?$/);
        if (sysRelMatch) {
          const pathSys = sysRelMatch[1];
          const subpath = sysRelMatch[2] || '';
          targetSys = pathSys;
          const isPublic = subpath === 'public/api.js' || subpath === 'public/tools.js' ||
                           subpath === 'public/api' || subpath === 'public/tools' ||
                           subpath === '' || subpath === 'index' || subpath === 'index.js';
          if (!isPublic && fromSys !== targetSys) {
            isDeep = true;
          } else if (fromSys === 'workspace' && targetSys === 'workspace' && isWorkspaceInternalViolation(f.rel, targetRel)) {
            isDeep = true;
          }
        }
      }
    }

    if (isDeep && targetSys) {
      if (!isExempt(exceptions, 'R10', f.rel, s.spec, targetRel)) {
        hits.push({ line: s.line, text: s.text });
      }
    }
  }

  return hits;
}

function checkRuleR11(f) {
  // R11: inside src/systems/<name>/internal/**, forbid imports of its own public/api.js or public/tools.js (Rule 7)
  const match = f.rel.match(/^src\/systems\/([^/]+)\/internal\//);
  if (!match) return [];
  const sys = match[1];
  const hits = [];
  for (const s of specifiers(f)) {
    if (s.spec === `#${sys}/api` || s.spec === `#${sys}/tools` ||
        s.spec.includes(`/systems/${sys}/public/`)) {
      hits.push({ line: s.line, text: s.text });
    }
  }
  return hits;
}

function checkRuleR12(f) {
  // R12: database & external storage SDK isolation across ALL code directories
  // DB clients (supabase, prisma, pg, mongoose) and cloud storage SDKs (S3, R2)
  // may only be imported inside src/systems/<name>/internal/(<module>/)?db/, dedicated storage adapter, or src/shared/db/supabase.js
  if (f.rel === 'lib/supabase.js' || f.rel === 'src/shared/db/supabase.js') return [];
  if (isSystemInternalDb(f.rel) || isSystemInternalStorage(f.rel)) return [];

  const hits = [];
  for (const s of specifiers(f)) {
    if (
      /@supabase\/|supabase|@prisma\/|prisma|\bpg\b|mongoose|@aws-sdk\//i.test(s.spec) ||
      /(^|\/)(?!authClient)[a-z]+Client(\.c?js)?$/i.test(s.spec)
    ) {
      hits.push({ line: s.line, text: s.text });
    }
  }
  return hits;
}

function checkRuleR13(f) {
  // R13: express and web middleware isolated to src/app.js, public/api.js, and internal/(<module>/)?middleware/
  if (!f.rel.startsWith('src/systems/')) return [];
  if (f.rel.endsWith('/public/api.js') || f.rel.endsWith('/public/api')) return [];
  if (/^src\/systems\/[^/]+\/internal\/(?:[^/]+\/)?middleware\//.test(f.rel)) return [];

  const hits = [];
  for (const s of specifiers(f)) {
    if (/^express(\/.*)?$|^multer$|^cookie-parser$/.test(s.spec)) {
      hits.push({ line: s.line, text: s.text });
    }
  }
  return hits;
}

function checkRuleR15(packageJsonPath = path.join(ROOT, 'package.json')) {
  // R15: Validate package.json #imports for src/systems/
  if (!fs.existsSync(packageJsonPath)) return [];
  try {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const imports = pkg.imports || {};
    const violations = [];
    for (const [key, target] of Object.entries(imports)) {
      if (typeof target === 'string' && target.includes('/systems/')) {
        if (key.includes('*') || target.includes('*')) {
          violations.push({ line: 1, text: `Wildcard system alias forbidden: ${key} -> ${target}` });
        } else if (!target.endsWith('/public/api.js') && !target.endsWith('/public/tools.js')) {
          violations.push({ line: 1, text: `System alias must point to public/api.js or public/tools.js: ${key} -> ${target}` });
        }
      }
    }
    return violations;
  } catch {
    return [];
  }
}

function checkRuleR16(f) {
  // R16: Zero outbound legacy imports from src/systems/** or src/shared/**
  // No file in src/systems/** or src/shared/** may import from legacy folders or legacy #aliases
  if (!f.rel.startsWith('src/systems/') && !f.rel.startsWith('src/shared/')) return [];

  const isInternalDb = isSystemInternalDb(f.rel);
  const hits = [];

  for (const s of specifiers(f)) {
    // 1. Check legacy #aliases
    const aliasMatch = s.spec.match(/^#([a-zA-Z0-9_.-]+)(?:\/(.*))?$/);
    if (aliasMatch) {
      const ns = aliasMatch[1];
      if (LEGACY_NAMESPACES.has(ns)) {
        // Allow #lib/supabase.js ONLY inside src/systems/<name>/internal/db/
        if (isInternalDb && s.spec === '#lib/supabase.js') continue;
        hits.push({ line: s.line, text: s.text });
        continue;
      }
    }

    // 2. Check relative or root-relative paths escaping out of src/systems/ or src/shared/
    let resolved = null;
    if (s.spec.startsWith('.')) {
      const abs = path.resolve(ROOT, path.dirname(f.rel), s.spec);
      resolved = path.relative(ROOT, abs).split(path.sep).join('/');
    } else if (/^(controllers|routes|middleware|lib|services|utils|config|src)\//.test(s.spec)) {
      resolved = s.spec;
    }

    if (resolved) {
      if (!resolved.startsWith('src/systems/') && !resolved.startsWith('src/shared/')) {
        if (isInternalDb && resolved === 'lib/supabase.js') continue;
        hits.push({ line: s.line, text: s.text });
      }
    }
  }
  return hits;
}

const ALLOWED_SRC_ENTRIES = new Set(['api', 'shared', 'systems', 'container.js']);
const FORBIDDEN_ROOT_DIRS = [
  'controllers',
  'routes',
  'lib',
  'middleware',
  'services',
  'utils',
  'config',
  'models',
  'workers',
  'queue',
  'domain',
  'platform',
  'infrastructure',
];

function checkRuleR17(rootDir = ROOT) {
  // R17: Canonical directory boundary lock — only api, shared, systems, and container.js allowed under src/, and no legacy code folders at root
  const violations = [];
  for (const dirName of FORBIDDEN_ROOT_DIRS) {
    const p = path.join(rootDir, dirName);
    if (fs.existsSync(p)) {
      violations.push({
        key: `R17|${dirName}`,
        detail: `${dirName}:1  Forbidden legacy root directory "${dirName}/" exists outside src/{api,shared,systems}`,
      });
    }
  }

  const srcDir = path.join(rootDir, 'src');
  if (fs.existsSync(srcDir)) {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!ALLOWED_SRC_ENTRIES.has(entry.name)) {
        const relPath = `src/${entry.name}`;
        violations.push({
          key: `R17|${relPath}`,
          detail: `${relPath}:1  Forbidden entry "${relPath}" inside src/ (only src/api, src/shared, src/systems, and src/container.js are allowed)`,
        });
      }
    }
  }

  return violations;
}

function checkRuleR18(f) {
  // R18: Standalone workflow-engine isolation — closed per-folder positive allowlist.
  // - internal/core/**: ONLY #shared, node:*, and intra-system relative paths.
  // - internal/skills/**: ONLY #shared, node:*, "yaml", and intra-system relative paths.
  // - All other workflow-engine files: ONLY #shared, #models/tools, node:*, and intra-system relative paths.
  // Forbids #shared/redis, all other #<system>/*, bullmq, ioredis, redis, @upstash/redis, and provider SDKs.
  if (!f.rel.startsWith('src/systems/workflow-engine/')) return [];

  const isCore = f.rel.startsWith('src/systems/workflow-engine/internal/core/');
  const isSkills = f.rel.startsWith('src/systems/workflow-engine/internal/skills/');

  const hits = [];
  for (const s of specifiers(f)) {
    const spec = s.spec;

    if (spec.startsWith('node:')) continue;

    if (spec.startsWith('.')) {
      const abs = path.resolve(ROOT, path.dirname(f.rel), spec);
      const resolved = path.relative(ROOT, abs).split(path.sep).join('/');
      if (resolved.startsWith('src/systems/workflow-engine/')) continue;
      hits.push({ line: s.line, text: s.text });
      continue;
    }

    if (spec.startsWith('#')) {
      if (spec === '#shared') continue;
      if (!isCore && !isSkills && spec === '#models/tools') continue;
      hits.push({ line: s.line, text: s.text });
      continue;
    }

    if (isSkills && spec === 'yaml') continue;

    hits.push({ line: s.line, text: s.text });
  }
  return hits;
}

function checkRuleR19(f) {
  // R19: Standalone workspace system isolation — closed positive allowlist (ADR-0019).
  // Permits ONLY:
  //   - node:* built-ins
  //   - intra-system relative paths inside src/systems/workspace/** (governed by R10/R11/R14)
  //   - #shared (and #shared/db/supabase.js ONLY inside internal/<mod>/db/**)
  //   - express ONLY inside public/api.js
  //   - multer ONLY inside internal/media/middleware/**
  //   - sharp ONLY inside internal/media/{ingestion,services}/**
  // Forbids #identity/*, #models/*, #generation/*, #billing/*, #workflow-engine/*, #shared/redis, Redis/BullMQ/AI SDKs.
  if (!f.rel.startsWith('src/systems/workspace/')) return [];

  const isPublicApi = f.rel === 'src/systems/workspace/public/api.js';
  const isInternalDb = isSystemInternalDb(f.rel);
  const isMediaMiddleware = f.rel.startsWith('src/systems/workspace/internal/media/middleware/');
  const isMediaSharpOwner =
    f.rel.startsWith('src/systems/workspace/internal/media/ingestion/') ||
    f.rel.startsWith('src/systems/workspace/internal/media/services/');

  const hits = [];
  for (const s of specifiers(f)) {
    const spec = s.spec;

    if (spec.startsWith('node:')) continue;

    if (spec.startsWith('.')) {
      const abs = path.resolve(ROOT, path.dirname(f.rel), spec);
      const resolved = path.relative(ROOT, abs).split(path.sep).join('/');
      if (resolved.startsWith('src/systems/workspace/')) continue;
      hits.push({ line: s.line, text: s.text });
      continue;
    }

    if (spec.startsWith('#')) {
      if (spec === '#shared') continue;
      if (isInternalDb && spec === '#shared/db/supabase.js') continue;
      hits.push({ line: s.line, text: s.text });
      continue;
    }

    if (isPublicApi && spec === 'express') continue;
    if (isMediaMiddleware && spec === 'multer') continue;
    if (isMediaSharpOwner && spec === 'sharp') continue;

    hits.push({ line: s.line, text: s.text });
  }
  return hits;
}

const R22_OBJECT_UTILS_FILE = 'src/systems/flow-engine/internal/schema/objectUtils.js';
const R22_CURSOR_UTILS_FILE = 'src/systems/flow-engine/internal/db/cursorUtils.js';
const R22_OBJECT_HELPER_NAMES =
  'isPlainObject|setOwnProp|assertSafeKey|deepFreeze|findForbiddenKeyOrDepth|assertNoForbiddenKeys|sanitizeValueRecursive|parseFieldPath|getByPath|setByPath|deleteByPath';
const R22_CURSOR_HELPER_NAMES =
  'normalizeCursorTimestamp|assertValidTimestampCursor';
const R22_DUP_OBJECT_HELPER_RE = new RegExp(
  `\\bfunction\\s+(?:${R22_OBJECT_HELPER_NAMES})\\b|\\b(?:const|let|var)\\s+(?:${R22_OBJECT_HELPER_NAMES})\\s*=\\s*(?:async\\s*)?(?:\\(|function\\b|[A-Za-z_$][\\w$]*\\s*=>)`,
  'g'
);
const R22_DUP_PROTO_SET_RE = /new\s+Set\s*\(\s*\[[^\]]*["'`]__proto__["'`]/g;
const R22_DUP_CURSOR_HELPER_RE = new RegExp(
  `\\bfunction\\s+(?:${R22_CURSOR_HELPER_NAMES})\\b|\\b(?:const|let|var)\\s+(?:${R22_CURSOR_HELPER_NAMES})\\s*=\\s*(?:async\\s*)?(?:\\(|function\\b|[A-Za-z_$][\\w$]*\\s*=>)|\\bSTRICT_ISO_UTC_RE\\b`,
  'g'
);

const R22_REGEX_PRECEDERS = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>', '\n']);
const R22_REGEX_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await']);

function stripJsComments(src, { maskStrings = true } = {}) {
  const len = src.length;
  const out = new Array(len);
  let i = 0;
  let lastNonWs = '\n';
  let lastIdent = '';

  const canStartRegex = () => R22_REGEX_PRECEDERS.has(lastNonWs) || R22_REGEX_KEYWORDS.has(lastIdent);

  while (i < len) {
    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';

    if (ch === '/' && next === '/') {
      while (i < len && src[i] !== '\n') {
        out[i] = src[i] === '\r' ? '\r' : ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < len) {
        if (src[i] === '*' && i + 1 < len && src[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          break;
        }
        out[i] = src[i] === '\n' || src[i] === '\r' ? src[i] : ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out[i] = maskStrings ? ' ' : ch;
      i += 1;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len) {
          out[i] = maskStrings ? ' ' : c;
          out[i + 1] = maskStrings ? (src[i + 1] === '\n' || src[i + 1] === '\r' ? src[i + 1] : ' ') : src[i + 1];
          i += 2;
          continue;
        }
        if (quote !== '`' && (c === '\n' || c === '\r')) {
          out[i] = c;
          i += 1;
          break;
        }
        out[i] = maskStrings ? (c === '\n' || c === '\r' ? c : ' ') : c;
        i += 1;
        if (c === quote) break;
      }
      lastNonWs = quote;
      lastIdent = '';
      continue;
    }

    if (ch === '/' && canStartRegex()) {
      out[i] = ch;
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = src[i];
        if (c === '\n' || c === '\r') {
          out[i] = c;
          i += 1;
          break;
        }
        if (c === '\\' && i + 1 < len) {
          out[i] = c;
          out[i + 1] = src[i + 1];
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        out[i] = c;
        i += 1;
        if (c === '/' && !inClass) break;
      }
      lastNonWs = '/';
      lastIdent = '';
      continue;
    }

    out[i] = ch;
    if (/[A-Za-z_$]/.test(ch)) {
      let ident = ch;
      let j = i + 1;
      while (j < len && /[\w$]/.test(src[j])) {
        out[j] = src[j];
        ident += src[j];
        j += 1;
      }
      lastNonWs = src[j - 1];
      lastIdent = ident;
      i = j;
      continue;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      lastNonWs = ch;
      lastIdent = '';
    }
    i += 1;
  }

  return out.join('');
}

function checkRuleR22(f) {
  // R22: flow-engine anti-bloat canonical leaf guardrail (zero duplicate object/path/prototype/cursor helpers).
  if (!f.rel.startsWith('src/systems/flow-engine/') || !/\.(c|m)?js$/.test(f.rel)) return [];

  const rawText = typeof f.text === 'string' ? f.text : (f.lines || []).join('\n');
  const codeOnly = stripJsComments(rawText, { maskStrings: true });
  const noComments = stripJsComments(rawText, { maskStrings: false });
  const hits = [];
  const checkObjectHelpers = f.rel !== R22_OBJECT_UTILS_FILE;
  const checkCursorHelpers = f.rel !== R22_CURSOR_UTILS_FILE;

  const collectMatches = (re, source, label, filterFn = null) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(source)) !== null) {
      if (filterFn && !filterFn(m)) continue;
      const lineNum = source.slice(0, m.index).split('\n').length;
      hits.push({
        line: lineNum,
        text: `${label}: ${(f.lines[lineNum - 1] || '').trim()}`,
      });
    }
  };

  if (checkObjectHelpers) {
    collectMatches(
      R22_DUP_OBJECT_HELPER_RE,
      codeOnly,
      `duplicate object/path helper outside ${R22_OBJECT_UTILS_FILE}`
    );
    collectMatches(
      R22_DUP_PROTO_SET_RE,
      noComments,
      `duplicate prototype-key Set outside ${R22_OBJECT_UTILS_FILE}`,
      (m) => codeOnly[m.index] === 'n'
    );
  }

  if (checkCursorHelpers) {
    collectMatches(
      R22_DUP_CURSOR_HELPER_RE,
      codeOnly,
      `duplicate cursor helper outside ${R22_CURSOR_UTILS_FILE}`
    );
  }

  return hits;
}

function checkRuleR21(f) {
  // R21: Isolated tools-only flow-engine purity & DB boundary (ADR-0021).
  // - Whole-system bans: zero public/<non-tools>, zero internal/controllers/**, zero internal/middleware/**,
  //   zero express/multer/cookie-parser, zero static/dynamic peer-system imports
  //   (#identity/*, #models/*, #workspace/*, #generation/*, #billing/*, #workflow-engine/*).
  // - Closed purity allowlists on internal/schema/**, internal/core/**, internal/nodes/** (zero Supabase/Redis/BullMQ/services/workers/DB).
  // - Closed DB allowlist: internal/db/** may ONLY be imported by internal/db/**, public/tools.js, RunHistoryService.js, and FlowStoreService.js.
  if (!f.rel.startsWith('src/systems/flow-engine/')) return [];

  if (
    /^src\/systems\/flow-engine\/public\/(?!tools\.js$)/.test(f.rel) ||
    f.rel.startsWith('src/systems/flow-engine/internal/controllers/') ||
    f.rel.startsWith('src/systems/flow-engine/internal/middleware/')
  ) {
    return [{ line: 1, text: `flow-engine is tools-only; HTTP gateway/controller/middleware "${f.rel}" is forbidden (ADR-0021)` }];
  }

  const isErrors = f.rel === 'src/systems/flow-engine/internal/errors.js';
  const isSchema = f.rel.startsWith('src/systems/flow-engine/internal/schema/');
  const isCore = f.rel.startsWith('src/systems/flow-engine/internal/core/');
  const isNodes = f.rel.startsWith('src/systems/flow-engine/internal/nodes/');
  const isDb = f.rel.startsWith('src/systems/flow-engine/internal/db/');
  const isWorkers = f.rel.startsWith('src/systems/flow-engine/internal/workers/');
  const isServices = f.rel.startsWith('src/systems/flow-engine/internal/services/');
  const isPublicTools = f.rel === 'src/systems/flow-engine/public/tools.js';
  const isDbAllowedImporter =
    isDb ||
    isPublicTools ||
    f.rel === 'src/systems/flow-engine/internal/services/RunHistoryService.js' ||
    f.rel === 'src/systems/flow-engine/internal/services/FlowStoreService.js';

  const hits = [];
  for (const s of specifiersWithMultiline(f)) {
    const spec = s.spec;

    if (spec.startsWith('node:')) continue;

    if (spec.startsWith('.')) {
      const abs = path.resolve(ROOT, path.dirname(f.rel), spec);
      const resolved = path.relative(ROOT, abs).split(path.sep).join('/');
      if (!resolved.startsWith('src/systems/flow-engine/')) {
        hits.push({ line: s.line, text: s.text });
        continue;
      }

      const isErrTarget =
        resolved === 'src/systems/flow-engine/internal/errors.js' ||
        resolved === 'src/systems/flow-engine/internal/errors';
      const isSchemaTarget = resolved.startsWith('src/systems/flow-engine/internal/schema/');
      const isCoreTarget = resolved.startsWith('src/systems/flow-engine/internal/core/');
      const isNodesTarget = resolved.startsWith('src/systems/flow-engine/internal/nodes/');
      const isDbTarget = resolved.startsWith('src/systems/flow-engine/internal/db/');

      if (isErrors) {
        hits.push({ line: s.line, text: s.text });
        continue;
      }
      if (isSchema && !isSchemaTarget && !isErrTarget) {
        hits.push({ line: s.line, text: s.text });
        continue;
      }
      if (isCore && !isCoreTarget && !isSchemaTarget && !isErrTarget) {
        hits.push({ line: s.line, text: s.text });
        continue;
      }
      if (isNodes && !isNodesTarget && !isCoreTarget && !isSchemaTarget && !isErrTarget) {
        hits.push({ line: s.line, text: s.text });
        continue;
      }
      if (isDbTarget && !isDbAllowedImporter) {
        hits.push({ line: s.line, text: s.text });
        continue;
      }
      if (isDb && !isDbTarget && !isErrTarget) {
        hits.push({ line: s.line, text: s.text });
        continue;
      }
      continue;
    }

    if (spec.startsWith('#')) {
      if (spec === '#shared') continue;
      if (isDb && spec === '#shared/db/supabase.js') continue;
      if ((isServices || isWorkers || isPublicTools) && spec === '#shared/redis') continue;
      hits.push({ line: s.line, text: s.text });
      continue;
    }

    if (spec === 'zod' && !isDb && !isErrors) continue;
    if ((isServices || isWorkers || isPublicTools) && (spec === 'bullmq' || spec === 'ioredis')) continue;
    if (isDb && spec === '@supabase/supabase-js') continue;

    hits.push({ line: s.line, text: s.text });
  }
  return hits;
}

const R20_PENDING_SYSTEMS = new Set([
  'workspace',
]);

function loadTestFiles(rootDir = ROOT) {
  const testSystemsDir = path.join(rootDir, 'tests', 'systems');
  const files = [];
  function walkTests(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== '.git') walkTests(full);
      } else if (/\.(c|m)?js$/.test(e.name)) {
        const text = fs.readFileSync(full, 'utf8');
        files.push({
          rel: path.relative(rootDir, full).split(path.sep).join('/'),
          text,
          lines: text.split(/\r?\n/),
        });
      }
    }
  }
  walkTests(testSystemsDir);
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function checkRuleR20(files, opts = {}) {
  // R20: Public-seam-only tests inside tests/systems/<sys>/** (ADR-0020).
  // Dormant billing is skipped per ADR-0018; systems in R20_PENDING_SYSTEMS are skipped until Waves 2-5 migrate them.
  const pendingSystems = opts.pendingSystems || R20_PENDING_SYSTEMS;
  const violations = [];

  for (const f of files) {
    const match = f.rel.match(/^tests\/systems\/([^/]+)\//);
    if (!match) continue;
    const sys = match[1];
    if (sys === 'billing' || pendingSystems.has(sys)) continue;

    const specs = specifiersWithMultiline(f);

    for (const s of specs) {
      const resolved = s.spec.startsWith('.')
        ? path.posix.normalize(path.posix.join(path.posix.dirname(f.rel), s.spec))
        : null;
      const isInternalImport =
        /^#[^/]+\/internal(?:\/|$)/.test(s.spec) ||
        /(?:^|\/)src\/systems\/[^/]+\/internal(?:\/|$)/.test(s.spec) ||
        Boolean(resolved && /^src\/systems\/[^/]+\/internal(?:\/|$)/.test(resolved));
      const isContainerImport =
        /^#container(?:\.js)?$/.test(s.spec) ||
        /(?:^|\/)src\/container(?:\.c?js)?$/.test(s.spec) ||
        Boolean(resolved && /^src\/container(?:\.c?js)?$/.test(resolved));

      if (isInternalImport || isContainerImport) {
        violations.push({
          rule: 'R20',
          key: `R20|${f.rel}`,
          detail: `${f.rel}:${s.line}  ${s.text.trim().slice(0, 110)}`,
        });
      }
    }

    f.lines.forEach((line, i) => {
      if (isComment(line)) return;
      if (/\breadFileSync\b|\breadFile\s*\(/.test(line) || /\bprocess\.exit\s*\(/.test(line)) {
        violations.push({
          rule: 'R20',
          key: `R20|${f.rel}`,
          detail: `${f.rel}:${i + 1}  ${line.trim().slice(0, 110)}`,
        });
      }
    });
  }

  return violations;
}

/**
 * Finds static import cycles across codebase files.
 */
function findImportCycles(files, packageImports = null) {
  const pkg = packageImports || (fs.existsSync(path.join(ROOT, 'package.json'))
    ? JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).imports || {}
    : {});

  const known = new Set(files.map((f) => f.rel));
  const normalizedKnown = new Map();
  for (const f of files) {
    normalizedKnown.set(f.rel.toLowerCase(), f.rel);
  }

  function resolveAlias(spec) {
    for (const [k, v] of Object.entries(pkg)) {
      if (k.includes('*')) {
        const [pre, post] = k.split('*');
        if (spec.startsWith(pre) && spec.endsWith(post)) {
          const mid = spec.slice(pre.length, spec.length - post.length);
          return v.replace('*', mid).replace(/^\.\//, '');
        }
      } else if (k === spec) {
        return v.replace(/^\.\//, '');
      }
    }
    return null;
  }

  const edges = new Map();
  for (const f of files) {
    const out = new Set();
    for (const s of specifiers(f)) {
      // Exclude dynamic import() to focus on static execution load-order cycles
      if (/import\s*\(/.test(s.text)) continue;

      let r = null;
      if (s.spec.startsWith('.')) {
        r = path.posix.normalize(path.posix.join(path.posix.dirname(f.rel), s.spec));
      } else if (s.spec.startsWith('#')) {
        r = resolveAlias(s.spec);
      }
      if (!r) continue;

      const candidates = [r, r + '.js', r + '/index.js'];
      let hit = candidates.find((c) => known.has(c));
      if (!hit) {
        // Case-insensitive fallback
        const lowerCandidate = candidates.map(c => c.toLowerCase()).find(c => normalizedKnown.has(c));
        if (lowerCandidate) {
          hit = normalizedKnown.get(lowerCandidate);
        }
      }

      if (hit && hit !== f.rel) {
        out.add(hit);
      }
    }
    edges.set(f.rel, [...out]);
  }

  // Tarjan's Strongly Connected Components
  let idx = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlinks = new Map();
  const cycles = [];

  function strongConnect(v) {
    indices.set(v, idx);
    lowlinks.set(v, idx);
    idx++;
    stack.push(v);
    onStack.add(v);

    for (const w of edges.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlinks.set(v, Math.min(lowlinks.get(v), lowlinks.get(w)));
      } else if (onStack.has(w)) {
        lowlinks.set(v, Math.min(lowlinks.get(v), indices.get(w)));
      }
    }

    if (lowlinks.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);

      if (component.length > 1) {
        cycles.push(component);
      }
    }
  }

  for (const v of edges.keys()) {
    if (!indices.has(v)) {
      strongConnect(v);
    }
  }

  return cycles;
}

function findSystemImportCycles(files) {
  const pkgPath = path.join(ROOT, 'package.json');
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).imports || {};
  } catch {}

  function resolveSystem(fileRel, spec) {
    if (spec.startsWith('#')) {
      const target = pkg[spec];
      if (typeof target === 'string') {
        const m = target.replace(/^\.\//, '').match(/^src\/systems\/([^/]+)\//);
        if (m) return m[1];
      }
      return null;
    }
    if (spec.startsWith('.')) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), spec));
      const m = resolved.match(/^src\/systems\/([^/]+)\//);
      if (m) return m[1];
    }
    return null;
  }

  const edges = new Map();
  for (const f of files) {
    const srcMatch = f.rel.match(/^src\/systems\/([^/]+)\//);
    if (!srcMatch) continue;
    const srcSys = srcMatch[1];
    if (!edges.has(srcSys)) edges.set(srcSys, new Set());
    for (const s of specifiers(f)) {
      if (/import\s*\(/.test(s.text)) continue;
      const targetSys = resolveSystem(f.rel, s.spec);
      if (targetSys && targetSys !== srcSys) {
        edges.get(srcSys).add(targetSys);
      }
    }
  }

  let idx = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlinks = new Map();
  const cycles = [];

  function strongConnect(v) {
    indices.set(v, idx);
    lowlinks.set(v, idx);
    idx++;
    stack.push(v);
    onStack.add(v);

    for (const w of edges.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlinks.set(v, Math.min(lowlinks.get(v), lowlinks.get(w)));
      } else if (onStack.has(w)) {
        lowlinks.set(v, Math.min(lowlinks.get(v), indices.get(w)));
      }
    }

    if (lowlinks.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1) {
        cycles.push(component);
      }
    }
  }

  for (const v of edges.keys()) {
    if (!indices.has(v)) {
      strongConnect(v);
    }
  }
  return cycles;
}

const grep = (file, regex) => {
  const hits = [];
  file.lines.forEach((l, i) => {
    if (!isComment(l) && regex.test(l)) hits.push({ line: i + 1, text: l });
  });
  return hits;
};

const RULES = [
  {
    id: 'R1',
    desc: 'routes/ and controllers/ must not import repositories, db, supabase or StorageService',
    run(f) {
      if (!/^(src\/)?(routes|controllers)\/|^src\/systems\/[^/]+\/internal\/(?:[^/]+\/)?controllers\//.test(f.rel)) return [];
      return specifiers(f).filter((s) =>
        /(^|\/)(db|repositories|repository)(\/|$)|Repository(\.c?js)?$|(^|\/)supabase(\/|$)|@supabase\/|StorageService/i.test(s.spec));
    },
  },
  {
    id: 'R2',
    desc: 'no console.* in source (use the structured logger)',
    run: (f) => grep(f, /\bconsole\.(log|error|warn|info|debug|trace)\s*\(/),
  },
  {
    id: 'R3',
    desc: 'process.env is read only in config/env files',
    run(f) {
      if (/(^|\/)(config|env)(\/|\.)|config\.c?js$|env\.c?js$/i.test(f.rel)) return [];
      return grep(f, /\bprocess\.env\b/);
    },
  },
  {
    id: 'R4',
    desc: 'MediaUploadService stays generic: no Element/Character/Workflow/entityType',
    run(f) {
      if (!/(^|\/)MediaUploadService\.c?js$/.test(f.rel)) return [];
      return grep(f, /\b(Element|Character|Workflow|entityType)/);
    },
  },
  {
    id: 'R7',
    desc: 'no `!== false` in media/upload/storage/rollback/cleanup code (confirmations must be `=== true`)',
    run(f) {
      if (!/media|upload|storage|rollback|reaper|cleanup/i.test(f.rel)) return [];
      return grep(f, /!==\s*false\b/);
    },
  },
  {
    id: 'R8',
    desc: 'no require() inside a service method (inject dependencies instead)',
    run(f) {
      if (!/Service\.c?js$/.test(f.rel)) return [];
      return grep(f, /^\s{2,}.*\brequire\(/);
    },
  },
  {
    id: 'R9',
    desc: 'every *Service.js has an `@owns` header line',
    run(f) {
      if (!/Service\.c?js$/.test(f.rel)) return [];
      return /@owns\s+\S/.test(f.text) ? [] : [{ line: 1, text: 'missing @owns header' }];
    },
  },
  {
    id: 'R10',
    desc: 'outside src/systems/<name>/, only public/api.js, public/tools.js, or index.js may be imported; workspace 7-module DAG (media L0 <- projects L1 <- {folders,characters,elements} L2 <- assets L3 <- trash L4) and root-aggregator seal strictly enforced',
    run: (f) => checkRuleR10(f),
  },
  {
    id: 'R11',
    desc: 'inside src/systems/<name>/internal/, forbidden to import own public/api.js or public/tools.js',
    run: (f) => checkRuleR11(f),
  },
  {
    id: 'R12',
    desc: 'database and storage clients isolated strictly to internal/(<module>/)?db/ or internal/(<module>/)?storage/',
    run: (f) => checkRuleR12(f),
  },
  {
    id: 'R13',
    desc: 'express and web frameworks isolated strictly to public/api.js and internal/(<module>/)?middleware/',
    run: (f) => checkRuleR13(f),
  },
  {
    id: 'R16',
    desc: 'zero outbound legacy imports from src/systems/** or src/shared/**',
    run: (f) => checkRuleR16(f),
  },
  {
    id: 'R18',
    desc: 'workflow-engine closed allowlist: zero Redis/BullMQ/DB/peer systems (core: #shared only; skills: +yaml; nodes: +#models/tools)',
    run: (f) => checkRuleR18(f),
  },
  {
    id: 'R19',
    desc: 'workspace standalone portability closed allowlist: zero peer systems (#identity/#models/#generation/#billing/#workflow-engine), zero #shared/redis, zero AI/queue SDKs',
    run: (f) => checkRuleR19(f),
  },
  {
    id: 'R21',
    desc: 'flow-engine isolated tools-only purity & DB boundary: zero public/api.js/controllers/express/peer systems, pure schema/core/nodes layers, DB confined to RunHistoryService & internal/db/**',
    run: (f) => checkRuleR21(f),
  },
  {
    id: 'R22',
    desc: 'flow-engine anti-bloat canonical leaf guardrail: zero duplicate object/path/prototype/cursor helpers outside internal/schema/objectUtils.js & internal/db/cursorUtils.js',
    run: (f) => checkRuleR22(f),
  },
];

function migrationViolations() {
  const dirs = [path.join(ROOT, 'supabase', 'migrations'), path.join(ROOT, '..', 'supabase', 'migrations')];
  const dir = dirs.find((d) => fs.existsSync(d));
  if (!dir) return { violations: [], note: 'R6 skipped: supabase/migrations not found' };
  const violations = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, name), 'utf8');
    if (!/security\s+definer/i.test(sql)) continue;
    const revokes = sql.match(/revoke\s[^;]*;/gi) || [];
    const ok = revokes.some((r) => /\bpublic\b/i.test(r) && /\banon\b/i.test(r) && /\bauthenticated\b/i.test(r));
    if (!ok) {
      violations.push({ rule: 'R6', key: `R6|supabase/migrations/${name}`, detail: `supabase/migrations/${name}:1  SECURITY DEFINER without REVOKE ... FROM PUBLIC, anon, authenticated` });
    }
  }
  return { violations, note: null };
}

function collect() {
  const files = loadFiles();
  const violations = [];
  for (const f of files) {
    for (const r of RULES) {
      for (const h of r.run(f)) {
        violations.push({ rule: r.id, key: `${r.id}|${f.rel}`, detail: `${f.rel}:${h.line}  ${h.text.trim().slice(0, 110)}` });
      }
    }
  }
  const mig = migrationViolations();
  violations.push(...mig.violations);

  // R14: Static import cycles across codebase (file-level AND system-level)
  const cycles = findImportCycles(files);
  for (const cycle of cycles) {
    const sorted = [...cycle].sort();
    const cycleSummary = sorted.join(' <-> ');
    for (const fileRel of sorted) {
      violations.push({
        rule: 'R14',
        key: `R14|${fileRel}`,
        detail: `${fileRel}:1  Import cycle: ${cycleSummary.slice(0, 100)}...`,
      });
    }
  }
  const sysCycles = findSystemImportCycles(files);
  for (const cycle of sysCycles) {
    const sorted = [...cycle].sort();
    const cycleSummary = sorted.join(' <-> ');
    violations.push({
      rule: 'R14',
      key: `R14|systems:${cycleSummary}`,
      detail: `src/systems/${sorted[0]}:1  System-level import cycle: ${cycleSummary}`,
    });
  }

  // R15: package.json #imports validation
  const pkgViolations = checkRuleR15();
  for (const pv of pkgViolations) {
    violations.push({
      rule: 'R15',
      key: 'R15|package.json',
      detail: `package.json:1  ${pv.text}`,
    });
  }

  // R17: Canonical directory boundary lock
  const dirViolations = checkRuleR17();
  for (const dv of dirViolations) {
    violations.push({
      rule: 'R17',
      key: dv.key,
      detail: dv.detail,
    });
  }

  // R20: Public-seam-only system tests (ADR-0020)
  violations.push(...checkRuleR20(loadTestFiles()));

  return { files, violations, note: mig.note };
}

function layerReport(files) {
  const lines = [];
  for (const [from, to] of [['src/platform/', '/domain/'], ['src/domain/', '/platform/']]) {
    const hits = [];
    for (const f of files.filter((x) => x.rel.startsWith(from))) {
      for (const s of specifiers(f)) if (s.spec.startsWith('.') && s.spec.includes(to)) hits.push(`${f.rel}:${s.line}  ${s.spec}`);
    }
    lines.push(`${from.split('/')[1]} -> ${to.replace(/\//g, '')}: ${hits.length} import(s)`);
    hits.forEach((h) => lines.push('   ' + h));
  }
  return lines;
}

function summary(violations, baseline, fresh) {
  const allRuleIds = ['R1', 'R2', 'R3', 'R4', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17', 'R18', 'R19', 'R20', 'R21', 'R22'];
  const ids = allRuleIds.sort((a, b) => {
    const numA = parseInt(a.replace(/\D/g, ''), 10);
    const numB = parseInt(b.replace(/\D/g, ''), 10);
    return numA - numB;
  });
  const desc = Object.fromEntries(RULES.map((r) => [r.id, r.desc]));
  desc.R6 = 'migrations with SECURITY DEFINER must REVOKE FROM PUBLIC, anon, authenticated';
  desc.R14 = 'zero static circular dependencies across codebase modules';
  desc.R15 = 'package.json #imports must map systems directly to public/api.js or public/tools.js';
  desc.R17 = 'canonical directory boundary lock (only src/{api,shared,systems,container.js}, no legacy root folders)';
  desc.R20 = 'tests/systems/<active>/** must test public seams only (zero internal/**, container.js, readFileSync/readFile, or process.exit)';

  const now = {}; const base = {}; const neu = {};
  for (const v of violations) now[v.rule] = (now[v.rule] || 0) + 1;
  for (const [k, n] of Object.entries(baseline || {})) base[k.split('|')[0]] = (base[k.split('|')[0]] || 0) + n;
  for (const x of fresh) neu[x.key.split('|')[0]] = (neu[x.key.split('|')[0]] || 0) + (x.found - x.allowed);
  console.log('Rule  Now  Baseline  New  Description');
  for (const id of ids) {
    console.log(`${id.padEnd(5)} ${String(now[id] || 0).padStart(3)}  ${String(base[id] || 0).padStart(8)}  ${String(neu[id] || 0).padStart(3)}  ${desc[id] || ''}`);
  }
}

function main() {
  const arg = process.argv[2] || '--check';
  const { files, violations, note } = collect();
  if (note) console.log(note);
  const counts = ratchet.countByKey(violations);

  if (arg === '--report') {
    for (const v of violations) console.log(`${v.rule} ${v.detail}`);
    console.log('\nCross-layer imports (report only, not enforced):');
    layerReport(files).forEach((l) => console.log(l));
    console.log('');
    summary(violations, ratchet.loadBaseline(BASELINE), []);
    return 0;
  }
  if (arg === '--init-baseline') {
    if (fs.existsSync(BASELINE)) { console.error('arch-baseline.json already exists. Use --shrink-baseline. Refusing to overwrite.'); return 1; }
    ratchet.writeBaseline(BASELINE, counts);
    summary(violations, counts, []);
    console.log(`\nWrote arch-baseline.json (${Object.keys(counts).length} entries). Review the counts above before committing.`);
    return 0;
  }
  const baseline = ratchet.loadBaseline(BASELINE);
  if (!baseline) { console.error('No arch-baseline.json. A human must run: node scripts/arch-check.cjs --init-baseline'); return 1; }

  if (arg === '--seed-rule') {
    const targetRule = process.argv[3];
    if (!targetRule) { console.error('Usage: --seed-rule <RULE_ID>'); return 1; }
    const updatedBaseline = { ...baseline };
    let seededCount = 0;
    for (const [k, v] of Object.entries(counts)) {
      if (k.startsWith(`${targetRule}|`) && !updatedBaseline[k]) {
        updatedBaseline[k] = v;
        seededCount++;
      }
    }
    ratchet.writeBaseline(BASELINE, updatedBaseline);
    console.log(`Seeded ${seededCount} baseline entries for rule ${targetRule}.`);
    return 0;
  }

  if (arg === '--shrink-baseline') {
    const next = ratchet.shrink(counts, baseline);
    ratchet.writeBaseline(BASELINE, next);
    console.log(`Baseline shrunk: ${Object.keys(baseline).length} -> ${Object.keys(next).length} entries (never raised).`);
    return 0;
  }
  const { fresh } = ratchet.compare(violations, baseline);
  summary(violations, baseline, fresh);
  if (fresh.length) {
    console.log('\nNEW VIOLATIONS (fix the code; do NOT edit arch-baseline.json):');
    for (const f of fresh) {
      console.log(`  ${f.key}  allowed ${f.allowed}, found ${f.found}`);
      f.items.forEach((i) => console.log('    ' + i.detail));
    }
    return 1;
  }
  console.log('\narch-check: OK (no new violations)');
  return 0;
}

if (require.main === module) {
  process.exit(main());
} else {
  module.exports = {
    ROOT,
    RULES,
    LEGACY_NAMESPACES,
    specifiers,
    isComment,
    isKnownSystem,
    loadExceptions,
    isExempt,
    isSystemInternalDb,
    isSystemInternalStorage,
    isWorkspaceInternalViolation,
    checkRuleR10,
    checkRuleR11,
    checkRuleR12,
    checkRuleR13,
    checkRuleR15,
    checkRuleR16,
    checkRuleR17,
    checkRuleR18,
    checkRuleR19,
    checkRuleR20,
    checkRuleR21,
    checkRuleR22,
    R20_PENDING_SYSTEMS,
    findImportCycles,
    collect,
  };
}
