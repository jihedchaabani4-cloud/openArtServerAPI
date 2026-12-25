#!/usr/bin/env node
'use strict';
/**
 * OpenAPI 3.1.0 & Postman Collection v2.1 Generator + Bidirectional Route Parity Gate
 *
 * Single source of truth: co-located Zod v4 `v1OpenApiRoutes` compiled by `src/api/docs/openapi.js`.
 *
 * Usage:
 *   node scripts/gen-openapi.cjs           # Verifies route parity and writes docs/api/openapi.json + postman/*
 *   node scripts/gen-openapi.cjs --check   # CI / gate mode: verifies 100% route parity & file freshness
 */
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const OPENAPI_OUT = path.join(ROOT, 'docs', 'api', 'openapi.json');
const POSTMAN_DIR = path.join(ROOT, 'postman');
const POSTMAN_COLLECTION_OUT = path.join(POSTMAN_DIR, 'apiOpenArt-v1.postman_collection.json');
const POSTMAN_ENV_OUT = path.join(POSTMAN_DIR, 'apiOpenArt-local.postman_environment.json');

const IGNORED_EXPRESS_ROUTES = new Set([
  'GET /health',
  'GET /ready',
  'GET /v1/openapi.json',
  'GET /v1/docs',
]);

const TAG_FOLDER_ORDER = [
  ['Auth', '01. Auth'],
  ['Projects', '02. Projects'],
  ['Folders', '03. Folders'],
  ['Media', '04. Media'],
  ['Assets', '05. Assets'],
  ['Trash', '06. Trash'],
  ['Characters', '07. Characters'],
  ['Elements', '08. Elements'],
  ['Models', '09. Models'],
  ['Generations', '10. Generations'],
  ['Flows', '11. Flows'],
];

const PARAM_VAR_DEFAULTS = {
  id: null,
  asset_id: '{{asset_id}}',
  media_id: '{{media_id}}',
  key: '{{model_key}}',
};

const TAG_ID_VAR_MAP = {
  Projects: '{{project_id}}',
  Folders: '{{folder_id}}',
  Trash: '{{asset_id}}',
  Media: '{{media_id}}',
  Assets: '{{asset_id}}',
  Characters: '{{character_id}}',
  Elements: '{{element_id}}',
  Generations: '{{generation_id}}',
  Models: '{{model_key}}',
};

const CAPTURE_VAR_BY_OP = {
  createProject: [{ path: 'data.id', varName: 'project_id' }],
  createFolder: [{ path: 'data.id', varName: 'folder_id' }],
  createMedia: [{ path: 'data.id', varName: 'media_id' }],
  createAsset: [
    { path: 'data.id', varName: 'asset_id' },
    { path: 'data.primary_media_id', varName: 'media_id' },
  ],
  createCharacter: [{ path: 'data.id', varName: 'character_id' }],
  createElement: [{ path: 'data.id', varName: 'element_id' }],
  createGeneration: [
    { path: 'data.id', varName: 'generation_id' },
    { path: 'data.asset_id', varName: 'asset_id' },
    { path: 'data.media_id', varName: 'media_id' },
  ],
};

function expressPathToOpenApi(expressPath) {
  return String(expressPath).replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function openApiPathToPostman(openApiPath) {
  return String(openApiPath).replace(/\{([A-Za-z0-9_]+)\}/g, ':$1');
}

function resolvePathVarValue(paramName, tag) {
  if (paramName === 'id') {
    return TAG_ID_VAR_MAP[tag] || `{{${paramName}}}`;
  }
  return PARAM_VAR_DEFAULTS[paramName] || `{{${paramName}}}`;
}

function defaultQueryExample(param) {
  const schema = param.schema || {};
  if (schema.default !== undefined) return String(schema.default);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return String(schema.enum[0]);
  if (schema.const !== undefined) return String(schema.const);
  if (param.name === 'project_id') return 'default';
  if (param.name === 'limit') return '20';
  return '';
}

function buildPostmanTestScript(operationId, op) {
  const successCodes = Object.keys(op.responses || {})
    .map((c) => Number(c))
    .filter((c) => c >= 200 && c < 400);

  const lines = [];
  if (successCodes.length > 0 && !successCodes.includes(302)) {
    lines.push(
      `pm.test("Status is ${successCodes.join(' or ')}", function () {`,
      `    pm.expect([${successCodes.join(', ')}]).to.include(pm.response.code);`,
      `});`
    );
  }

  const captures = CAPTURE_VAR_BY_OP[operationId];
  if (Array.isArray(captures) && captures.length > 0) {
    lines.push(
      `if (pm.response.code >= 200 && pm.response.code < 300) {`,
      `    const json = pm.response.json();`
    );
    for (const cap of captures) {
      const expr = cap.path
        .split('.')
        .reduce((acc, part) => `${acc}?.${part}`, 'json');
      lines.push(
        `    if (${expr}) { pm.collectionVariables.set("${cap.varName}", String(${expr})); }`
      );
    }
    lines.push(`}`);
  }

  return lines;
}

function buildPostmanCollection(spec) {
  const folderMap = new Map();
  for (const [tag, folderName] of TAG_FOLDER_ORDER) {
    const tagMeta = (spec.tags || []).find((t) => t.name === tag);
    folderMap.set(tag, {
      name: folderName,
      description: tagMeta?.description || '',
      item: [],
    });
  }

  for (const [openApiPath, methodsObj] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(methodsObj || {})) {
      const upperMethod = method.toUpperCase();
      const tag = (op.tags && op.tags[0]) || 'General';
      if (!folderMap.has(tag)) {
        folderMap.set(tag, { name: tag, description: '', item: [] });
      }

      const postmanPath = openApiPathToPostman(openApiPath);
      const pathSegments = postmanPath.replace(/^\//, '').split('/');
      const pathParams = [];
      const queryParams = [];
      const headers = [];

      for (const param of op.parameters || []) {
        if (param.in === 'path') {
          pathParams.push({
            key: param.name,
            value: resolvePathVarValue(param.name, tag),
            description: param.description || '',
          });
        } else if (param.in === 'query') {
          queryParams.push({
            key: param.name,
            value: defaultQueryExample(param),
            description: param.description || '',
            disabled: !param.required,
          });
        } else if (param.in === 'header') {
          headers.push({
            key: param.name,
            value: param.name.toLowerCase() === 'idempotency-key' ? '{{$guid}}' : '',
            description: param.description || '',
            disabled: param.name.toLowerCase() !== 'idempotency-key' && !param.required,
          });
        }
      }

      let body = undefined;
      const jsonContent = op.requestBody?.content?.['application/json'];
      const multipartContent = op.requestBody?.content?.['multipart/form-data'];
      if (jsonContent) {
        headers.push({
          key: 'Content-Type',
          value: 'application/json',
        });
        const sample = jsonContent.example !== undefined ? jsonContent.example : {};
        body = {
          mode: 'raw',
          raw: JSON.stringify(sample, null, 2),
          options: { raw: { language: 'json' } },
        };
      } else if (multipartContent) {
        const props = multipartContent.schema?.properties || {};
        body = {
          mode: 'formdata',
          formdata: Object.entries(props).map(([k, v]) => ({
            key: k,
            type: v?.format === 'binary' ? 'file' : 'text',
            value: v?.format === 'binary' ? undefined : '',
            description: v?.description || '',
          })),
        };
      }

      const isNoAuth = Array.isArray(op.security) && op.security.length === 0;
      const testLines = buildPostmanTestScript(op.operationId, op);

      const requestObj = {
        method: upperMethod,
        header: headers,
        url: {
          raw: `{{base_url}}${postmanPath}`,
          host: ['{{base_url}}'],
          path: pathSegments,
          ...(queryParams.length > 0 ? { query: queryParams } : {}),
          ...(pathParams.length > 0 ? { variable: pathParams } : {}),
        },
        description: op.description || op.summary || '',
        ...(isNoAuth ? { auth: { type: 'noauth' } } : {}),
        ...(body ? { body } : {}),
      };

      const savedResponses = [];
      let addedErrorExample = false;
      for (const [code, respDef] of Object.entries(op.responses || {})) {
        const numericCode = Number(code);
        const isError = numericCode >= 400;
        if (isError && addedErrorExample) continue;
        const respExample = respDef?.content?.['application/json']?.example;
        if (respExample !== undefined) {
          if (isError) addedErrorExample = true;
          savedResponses.push({
            name: `${code} — ${respDef.description || 'Response'}`,
            originalRequest: {
              method: requestObj.method,
              header: requestObj.header,
              url: requestObj.url,
              ...(requestObj.body ? { body: requestObj.body } : {}),
            },
            status: numericCode < 400 ? 'OK' : 'Error',
            code: numericCode,
            _postman_previewlanguage: 'json',
            header: [{ key: 'Content-Type', value: 'application/json' }],
            body: JSON.stringify(respExample, null, 2),
          });
        }
      }

      const item = {
        name: `${upperMethod} ${openApiPath} — ${op.summary || op.operationId}`,
        request: requestObj,
        response: savedResponses,
        ...(testLines.length > 0
          ? {
              event: [
                {
                  listen: 'test',
                  script: {
                    type: 'text/javascript',
                    exec: testLines,
                  },
                },
              ],
            }
          : {}),
      };

      folderMap.get(tag).item.push(item);
    }
  }

  return {
    info: {
      _postman_id: 'a7c41f20-8e34-4c61-9b1f-openartv1001',
      name: 'apiOpenArt v1 — Headless AI & Media API',
      description:
        'Generated deterministically from OpenAPI 3.1 (`docs/api/openapi.json`). Covers all active `/v1/*` endpoints with Bearer token inheritance, auto-captured resource IDs, and `Idempotency-Key` support.',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    auth: {
      type: 'bearer',
      bearer: [
        {
          key: 'token',
          value: '{{access_token}}',
          type: 'string',
        },
      ],
    },
    variable: [
      { key: 'base_url', value: 'http://localhost:3000', type: 'string' },
      { key: 'access_token', value: '', type: 'string' },
      { key: 'project_id', value: 'default', type: 'string' },
      { key: 'folder_id', value: '', type: 'string' },
      { key: 'media_id', value: '', type: 'string' },
      { key: 'asset_id', value: '', type: 'string' },
      { key: 'character_id', value: '', type: 'string' },
      { key: 'element_id', value: '', type: 'string' },
      { key: 'generation_id', value: '', type: 'string' },
      { key: 'model_key', value: 'nano_banana_2_1', type: 'string' },
    ],
    item: Array.from(folderMap.values()).filter((f) => f.item.length > 0),
  };
}

function buildLocalPostmanEnvironment() {
  return {
    id: 'b8d52e31-9f45-4d72-8c2e-openartenv01',
    name: 'apiOpenArt — Local',
    values: [
      { key: 'base_url', value: 'http://localhost:3000', type: 'default', enabled: true },
      { key: 'access_token', value: '', type: 'secret', enabled: true },
      { key: 'project_id', value: 'default', type: 'default', enabled: true },
      { key: 'folder_id', value: '', type: 'default', enabled: true },
      { key: 'media_id', value: '', type: 'default', enabled: true },
      { key: 'asset_id', value: '', type: 'default', enabled: true },
      { key: 'character_id', value: '', type: 'default', enabled: true },
      { key: 'element_id', value: '', type: 'default', enabled: true },
      { key: 'generation_id', value: '', type: 'default', enabled: true },
      { key: 'model_key', value: 'nano_banana_2_1', type: 'default', enabled: true },
    ],
    _postman_variable_scope: 'environment',
  };
}

function verifyRouteParity(expressRoutes, spec) {
  const liveRoutes = new Set();
  for (const r of expressRoutes) {
    const rawKey = `${r.method.toUpperCase()} ${r.path}`;
    if (IGNORED_EXPRESS_ROUTES.has(rawKey)) continue;
    liveRoutes.add(`${r.method.toUpperCase()} ${expressPathToOpenApi(r.path)}`);
  }

  const specRoutes = new Set();
  for (const [openApiPath, methodsObj] of Object.entries(spec.paths || {})) {
    for (const method of Object.keys(methodsObj || {})) {
      specRoutes.add(`${method.toUpperCase()} ${openApiPath}`);
    }
  }

  const undocumented = [...liveRoutes].filter((r) => !specRoutes.has(r)).sort();
  const phantom = [...specRoutes].filter((r) => !liveRoutes.has(r)).sort();

  return {
    liveCount: liveRoutes.size,
    specCount: specRoutes.size,
    undocumented,
    phantom,
    ok: undocumented.length === 0 && phantom.length === 0,
  };
}

function normalizeNewlines(s) {
  return String(s).replace(/\r\n/g, '\n');
}

async function run() {
  const isCheck = process.argv.includes('--check');

  // Ensure hermetic test defaults so container/env load cleanly without external credentials
  process.env.NODE_ENV = process.env.NODE_ENV || 'test';
  await import(pathToFileURL(path.join(ROOT, 'tests', 'setup-env.js')).href);

  const { extractRoutes } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'dump-routes.js')).href);
  const { buildOpenApiSpec } = await import(
    pathToFileURL(path.join(ROOT, 'src', 'api', 'docs', 'openapi.js')).href
  );

  const expressRoutes = extractRoutes();
  const spec = buildOpenApiSpec({ serverUrl: 'http://localhost:3000' });
  const parity = verifyRouteParity(expressRoutes, spec);

  if (!parity.ok) {
    console.error('OpenAPI route parity check FAILED:');
    if (parity.undocumented.length > 0) {
      console.error('  Undocumented Express routes (missing from v1OpenApiRoutes):');
      for (const r of parity.undocumented) console.error(`    - ${r}`);
    }
    if (parity.phantom.length > 0) {
      console.error('  Phantom OpenAPI routes (not mounted in Express v1Router):');
      for (const r of parity.phantom) console.error(`    - ${r}`);
    }
    process.exit(1);
  }

  const expectedOpenApi = `${JSON.stringify(spec, null, 2)}\n`;
  const expectedCollection = `${JSON.stringify(buildPostmanCollection(spec), null, 2)}\n`;
  const expectedEnv = `${JSON.stringify(buildLocalPostmanEnvironment(), null, 2)}\n`;

  const artifacts = [
    { label: 'docs/api/openapi.json', filePath: OPENAPI_OUT, content: expectedOpenApi },
    {
      label: 'postman/apiOpenArt-v1.postman_collection.json',
      filePath: POSTMAN_COLLECTION_OUT,
      content: expectedCollection,
    },
    {
      label: 'postman/apiOpenArt-local.postman_environment.json',
      filePath: POSTMAN_ENV_OUT,
      content: expectedEnv,
    },
  ];

  if (isCheck) {
    const stale = [];
    for (const art of artifacts) {
      if (!fs.existsSync(art.filePath)) {
        stale.push(`${art.label} (missing)`);
        continue;
      }
      const current = fs.readFileSync(art.filePath, 'utf8');
      if (normalizeNewlines(current) !== normalizeNewlines(art.content)) {
        stale.push(`${art.label} (out of date)`);
      }
    }
    if (stale.length > 0) {
      console.error('OpenAPI / Postman artifacts are out of date. Run: npm run openapi');
      for (const s of stale) console.error(`  - ${s}`);
      process.exit(1);
    }
    console.log(`openapi & postman parity: OK (${parity.specCount}/${parity.liveCount} routes in sync)`);
    process.exit(0);
  }

  for (const art of artifacts) {
    fs.mkdirSync(path.dirname(art.filePath), { recursive: true });
    fs.writeFileSync(art.filePath, art.content, 'utf8');
    console.log(`wrote ${art.label}`);
  }
  console.log(`openapi & postman parity: OK (${parity.specCount}/${parity.liveCount} routes in sync)`);
  process.exit(0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
