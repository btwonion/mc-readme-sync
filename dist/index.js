'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const ACTION_NAME = 'mc-readme-sync';
const MODRINTH_API = 'https://api.modrinth.com/v2';
const CURSEFORGE_API = 'https://minecraft.curseforge.com/api';
const PLATFORMS = ['curseforge', 'modrinth'];

const MARKER_LINE = /^<!--\s*readme-sync:([\w-]+)((?:(?!-->).)*)-->$/i;
const MARKER_ANYWHERE = /<!--\s*readme-sync\s*:/i;
const INLINE_CODE = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;
// Fences may be nested in block quotes and list items.
const FENCE_OPEN = /^(?:[\s>]|[-*+]\s|\d+[.)]\s)*(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^[\s>]*(`{3,}|~{3,})\s*$/;

function getInput(name, options = {}) {
  const key = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const value = (process.env[key] || '').trim();

  if (options.required && !value) {
    throw new Error(`Input required and not supplied: ${name}`);
  }

  return value;
}

function workflowCommand(command, message) {
  const escaped = String(message)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
  process.stdout.write(`::${command}::${escaped}\n`);
}

function info(message) {
  process.stdout.write(`${message}\n`);
}

function resolveReadmePath(workspace, inputPath) {
  const root = path.resolve(workspace);
  const file = path.resolve(root, inputPath);
  const relative = path.relative(root, file);

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`readme-path must point to a file inside ${root}`);
  }

  return file;
}

function isServiceConfigured(platform, apiKey, projectId) {
  const prefix = platform.toLowerCase();
  const apiKeyInput = `${prefix}-api-key`;
  const projectIdInput = `${prefix}-project-id`;

  if (apiKey && !projectId) {
    throw new Error(`${projectIdInput} is required when ${apiKeyInput} is supplied`);
  }

  if (projectId && !apiKey) {
    throw new Error(`${apiKeyInput} is required when ${projectIdInput} is supplied`);
  }

  return Boolean(apiKey && projectId);
}

function parseMarker(line, location) {
  const text = line.trim();
  const match = MARKER_LINE.exec(text);

  if (!match) {
    if (MARKER_ANYWHERE.test(text.replace(INLINE_CODE, ''))) {
      throw new Error(`${location}: malformed readme-sync marker; it must be a complete comment on its own line`);
    }
    return null;
  }

  const name = match[1].toLowerCase();
  const args = match[2].toLowerCase().split(/[\s,]+/).filter(Boolean);

  if (name === 'exclude') {
    const unknown = args.find((arg) => !PLATFORMS.includes(arg));
    if (unknown) {
      throw new Error(`${location}: unknown platform "${unknown}"; expected ${PLATFORMS.join(' or ')}`);
    }
    return { name, platforms: args.length ? args : PLATFORMS };
  }

  if (name === 'end') {
    if (args.length) {
      throw new Error(`${location}: readme-sync:end does not accept arguments`);
    }
    return { name };
  }

  throw new Error(`${location}: unknown marker readme-sync:${name}`);
}

function filterReadme(content, platform, readmePath = 'README.md') {
  const target = platform.toLowerCase();
  const output = [];
  let fence = null;
  let section = null;
  let afterMarker = false;

  content.split(/(?<=\n)/).forEach((line, index) => {
    const location = `${readmePath}:${index + 1}`;

    if (fence) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        fence = null;
      }
    } else {
      const marker = parseMarker(line, location);

      if (marker?.name === 'exclude') {
        if (section) {
          throw new Error(`${location}: nested readme-sync:exclude; the section from line ${section.line} is still open`);
        }
        section = { line: index + 1, excluded: marker.platforms.includes(target) };
        afterMarker = true;
        return;
      }

      if (marker?.name === 'end') {
        if (!section) {
          throw new Error(`${location}: readme-sync:end without a matching readme-sync:exclude`);
        }
        section = null;
        afterMarker = true;
        return;
      }

      fence = FENCE_OPEN.exec(line)?.[1] ?? null;
    }

    if (section?.excluded) {
      return;
    }

    // Avoid doubled blank lines where a marker or section was removed.
    if (afterMarker && !line.trim() && !output.at(-1)?.trim()) {
      return;
    }

    afterMarker = false;
    output.push(line);
  });

  if (section) {
    throw new Error(`${readmePath}:${section.line}: readme-sync:exclude is never closed with readme-sync:end`);
  }

  return output.join('');
}

async function responseError(platform, response) {
  let details = '';

  try {
    details = (await response.text()).trim();
  } catch {
    // The status is still useful when a response body cannot be read.
  }

  const suffix = details ? `: ${details.slice(0, 1000)}` : '';
  return new Error(`${platform} returned HTTP ${response.status}${suffix}`);
}

async function updateCurseForge({ apiKey, projectId, description, fetchImpl = fetch }) {
  if (!/^\d+$/.test(projectId)) {
    throw new Error('curseforge-project-id must be numeric');
  }

  const form = new FormData();
  form.append('metadata', JSON.stringify({
    description,
    descriptionType: 'markdown',
  }));

  const response = await fetchImpl(
    `${CURSEFORGE_API}/projects/${encodeURIComponent(projectId)}/update-project`,
    {
      method: 'POST',
      headers: {
        'X-Api-Token': apiKey,
      },
      body: form,
      signal: AbortSignal.timeout(30_000),
    },
  );

  if (!response.ok) {
    throw await responseError('CurseForge', response);
  }
}

async function updateModrinth({ apiKey, projectId, description, repository, fetchImpl = fetch }) {
  const userAgent = repository
    ? `${repository}/${ACTION_NAME}`
    : ACTION_NAME;

  const response = await fetchImpl(
    `${MODRINTH_API}/project/${encodeURIComponent(projectId)}`,
    {
      method: 'PATCH',
      headers: {
        Accept: 'application/json',
        Authorization: apiKey,
        'Content-Type': 'application/json',
        'User-Agent': userAgent,
      },
      body: JSON.stringify({ body: description }),
      signal: AbortSignal.timeout(30_000),
    },
  );

  if (!response.ok) {
    throw await responseError('Modrinth', response);
  }
}

async function run({
  emitCommand = workflowCommand,
  log = info,
  fetchImpl = fetch,
  readFile = fs.readFile,
} = {}) {
  const modrinthApiKey = getInput('modrinth-api-key');
  const curseforgeApiKey = getInput('curseforge-api-key');
  const modrinthProjectId = getInput('modrinth-project-id');
  const curseforgeProjectId = getInput('curseforge-project-id');
  const readmePath = getInput('readme-path') || 'README.md';
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const modrinthEnabled = isServiceConfigured(
    'Modrinth',
    modrinthApiKey,
    modrinthProjectId,
  );
  const curseforgeEnabled = isServiceConfigured(
    'CurseForge',
    curseforgeApiKey,
    curseforgeProjectId,
  );

  if (!modrinthEnabled && !curseforgeEnabled) {
    return;
  }

  if (modrinthEnabled) {
    emitCommand('add-mask', modrinthApiKey);
  }
  if (curseforgeEnabled) {
    emitCommand('add-mask', curseforgeApiKey);
  }

  const file = resolveReadmePath(workspace, readmePath);
  const description = await readFile(file, 'utf8');

  if (!description.trim()) {
    throw new Error(`${readmePath} is empty`);
  }

  // Filter for every enabled platform first, so invalid markers prevent all uploads.
  const describe = (platform) => {
    const filtered = filterReadme(description, platform, readmePath);
    if (!filtered.trim()) {
      throw new Error(`${readmePath} has no content left for ${platform} after exclusions`);
    }
    return filtered;
  };
  const curseforgeDescription = curseforgeEnabled && describe('CurseForge');
  const modrinthDescription = modrinthEnabled && describe('Modrinth');

  const operations = [];

  if (curseforgeEnabled) {
    operations.push({
      platform: 'CurseForge',
      update: updateCurseForge({
        apiKey: curseforgeApiKey,
        projectId: curseforgeProjectId,
        description: curseforgeDescription,
        fetchImpl,
      }),
    });
  }

  if (modrinthEnabled) {
    operations.push({
      platform: 'Modrinth',
      update: updateModrinth({
        apiKey: modrinthApiKey,
        projectId: modrinthProjectId,
        description: modrinthDescription,
        repository: process.env.GITHUB_REPOSITORY,
        fetchImpl,
      }),
    });
  }

  const updates = await Promise.allSettled(
    operations.map(({ update }) => update),
  );
  const failures = [];

  updates.forEach((result, index) => {
    const { platform } = operations[index];
    if (result.status === 'fulfilled') {
      log(`${platform} description updated`);
    } else {
      failures.push(`${platform}: ${result.reason.message}`);
    }
  });

  if (failures.length) {
    throw new Error(failures.join('\n'));
  }
}

if (require.main === module) {
  run().catch((error) => {
    workflowCommand('error', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

module.exports = {
  CURSEFORGE_API,
  MODRINTH_API,
  filterReadme,
  getInput,
  isServiceConfigured,
  resolveReadmePath,
  run,
  updateCurseForge,
  updateModrinth,
};
