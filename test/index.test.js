'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  CURSEFORGE_API,
  MODRINTH_API,
  filterReadme,
  isServiceConfigured,
  resolveReadmePath,
  run,
  updateCurseForge,
  updateModrinth,
} = require('../dist/index.js');

function successfulFetch(inspect) {
  return async (url, options) => {
    inspect(url, options);
    return new Response(null, { status: 204 });
  };
}

async function withInputs(inputs, callback) {
  const inputNames = [
    'modrinth-api-key',
    'curseforge-api-key',
    'modrinth-project-id',
    'curseforge-project-id',
    'readme-path',
  ];
  const entries = inputNames.map((name) => [
    `INPUT_${name.toUpperCase()}`,
    process.env[`INPUT_${name.toUpperCase()}`],
  ]);

  for (const [key] of entries) {
    delete process.env[key];
  }
  for (const [name, value] of Object.entries(inputs)) {
    process.env[`INPUT_${name.toUpperCase()}`] = value;
  }

  try {
    return await callback();
  } finally {
    for (const [key, value] of entries) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test('sends the Markdown body as CurseForge multipart metadata', async () => {
  await updateCurseForge({
    apiKey: 'curse-secret',
    projectId: '12345',
    description: '# Hello',
    fetchImpl: successfulFetch((url, options) => {
      assert.equal(url, `${CURSEFORGE_API}/projects/12345/update-project`);
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['X-Api-Token'], 'curse-secret');
      assert.equal(options.headers['Content-Type'], undefined);
      assert.ok(options.body instanceof FormData);
      assert.deepEqual([...options.body.keys()], ['metadata']);
      assert.deepEqual(JSON.parse(options.body.get('metadata')), {
        description: '# Hello',
        descriptionType: 'markdown',
      });
    }),
  });
});

test('sends the Markdown body to the Modrinth project endpoint', async () => {
  await updateModrinth({
    apiKey: 'modrinth-secret',
    projectId: 'example slug',
    description: '# Hello',
    repository: 'owner/repository',
    fetchImpl: successfulFetch((url, options) => {
      assert.equal(url, `${MODRINTH_API}/project/example%20slug`);
      assert.equal(options.method, 'PATCH');
      assert.equal(options.headers.Authorization, 'modrinth-secret');
      assert.equal(options.headers['User-Agent'], 'owner/repository/mc-readme-sync');
      assert.deepEqual(JSON.parse(options.body), { body: '# Hello' });
    }),
  });
});

test('rejects a non-numeric CurseForge project ID before making a request', async () => {
  await assert.rejects(
    updateCurseForge({
      apiKey: 'secret',
      projectId: 'not-a-number',
      description: '# Hello',
      fetchImpl: () => assert.fail('fetch should not be called'),
    }),
    /must be numeric/,
  );
});

test('rejects a README path outside the workspace', () => {
  assert.throws(
    () => resolveReadmePath('/repo', '../README.md'),
    /must point to a file inside/,
  );
});

test('includes an API response body in an error', async () => {
  await assert.rejects(
    updateModrinth({
      apiKey: 'secret',
      projectId: 'missing',
      description: '# Hello',
      fetchImpl: async () => new Response(
        JSON.stringify({ error: 'not_found' }),
        { status: 404 },
      ),
    }),
    /Modrinth returned HTTP 404.*not_found/,
  );
});

test('does nothing when neither service is configured', async () => {
  await withInputs({}, () => run({
    emitCommand: () => {},
    readFile: () => assert.fail('README should not be read'),
    fetchImpl: () => assert.fail('fetch should not be called'),
  }));
});

test('syncs only CurseForge when only CurseForge is configured', async () => {
  let requests = 0;

  await withInputs({
    'curseforge-api-key': 'curse-secret',
    'curseforge-project-id': '12345',
  }, () => run({
    emitCommand: () => {},
    log: () => {},
    readFile: async () => '# CurseForge only',
    fetchImpl: successfulFetch((url) => {
      requests += 1;
      assert.equal(url, `${CURSEFORGE_API}/projects/12345/update-project`);
    }),
  }));

  assert.equal(requests, 1);
});

test('syncs only Modrinth when only Modrinth is configured', async () => {
  let requests = 0;

  await withInputs({
    'modrinth-api-key': 'modrinth-secret',
    'modrinth-project-id': 'example-project',
  }, () => run({
    emitCommand: () => {},
    log: () => {},
    readFile: async () => '# Modrinth only',
    fetchImpl: successfulFetch((url) => {
      requests += 1;
      assert.equal(url, `${MODRINTH_API}/project/example-project`);
    }),
  }));

  assert.equal(requests, 1);
});

test('logs successful updates without creating notice annotations', async () => {
  const commands = [];
  const messages = [];

  await withInputs({
    'modrinth-api-key': 'modrinth-secret',
    'modrinth-project-id': 'example-project',
    'curseforge-api-key': 'curse-secret',
    'curseforge-project-id': '12345',
  }, () => run({
    emitCommand: (command, message) => commands.push([command, message]),
    log: (message) => messages.push(message),
    readFile: async () => '# Both services',
    fetchImpl: successfulFetch(() => {}),
  }));

  assert.deepEqual(messages, [
    'CurseForge description updated',
    'Modrinth description updated',
  ]);
  assert.equal(commands.some(([command]) => command === 'notice'), false);
});

test('rejects a partial service configuration', () => {
  assert.throws(
    () => isServiceConfigured('Modrinth', 'secret', ''),
    /modrinth-project-id is required/,
  );
  assert.throws(
    () => isServiceConfigured('CurseForge', '', '12345'),
    /curseforge-api-key is required/,
  );
});

test('leaves a README without markers untouched', () => {
  const readme = '\n# Hello\r\n\r\n\r\n<!-- a comment -->\r\nText';
  assert.equal(filterReadme(readme, 'Modrinth'), readme);
});

test('removes excluded sections, their markers, and doubled blank lines', () => {
  const readme = '# Hello\n\n<!-- readme-sync:exclude -->\n## Building\n<!-- readme-sync:end -->\n\n## Features\n';
  assert.equal(filterReadme(readme, 'Modrinth'), '# Hello\n\n## Features\n');
  assert.equal(filterReadme(readme, 'CurseForge'), '# Hello\n\n## Features\n');
  assert.equal(
    filterReadme(readme.replaceAll('\n', '\r\n'), 'Modrinth'),
    '# Hello\r\n\r\n## Features\r\n',
  );
});

test('excludes a section only from the named platforms', () => {
  const readme = 'A\n\n<!-- readme-sync:exclude modrinth -->\nB\n<!-- readme-sync:end -->\n\nC\n';
  assert.equal(filterReadme(readme, 'Modrinth'), 'A\n\nC\n');
  assert.equal(filterReadme(readme, 'CurseForge'), 'A\n\nB\n\nC\n');

  const both = readme.replace('modrinth', 'Modrinth, CurseForge');
  assert.equal(filterReadme(both, 'Modrinth'), 'A\n\nC\n');
  assert.equal(filterReadme(both, 'CurseForge'), 'A\n\nC\n');
});

test('ignores markers inside code', () => {
  const marker = '<!-- readme-sync:exclude -->';
  for (const readme of [
    `\`\`\`markdown\n${marker}\n\`\`\`\n`,
    `~~~~\n~~~\n${marker}\n~~~~\n`,
    `1. \`\`\`md\n   ${marker}\n   \`\`\`\n`,
    `Use \`${marker}\` to start.\n`,
  ]) {
    assert.equal(filterReadme(readme, 'Modrinth'), readme);
  }

  // A fenced end marker does not close the section, and a fence in a list closes correctly.
  assert.equal(
    filterReadme(`${marker}\n\`\`\`\n<!-- readme-sync:end -->\n\`\`\`\nhidden\n<!-- readme-sync:end -->\nshown`, 'Modrinth'),
    'shown',
  );
  assert.equal(
    filterReadme(`- \`\`\`sh\n  x\n  \`\`\`\n${marker}\nhidden\n<!-- readme-sync:end -->\n`, 'Modrinth'),
    '- ```sh\n  x\n  ```\n',
  );
});

test('rejects invalid markers with their line number', () => {
  const start = '<!-- readme-sync:exclude -->';
  const end = '<!-- readme-sync:end -->';
  for (const [readme, message] of [
    [`A\n${start}\nB`, /docs\/PAGE\.md:2: .*never closed/],
    [`A\n${end}`, /docs\/PAGE\.md:2: .*without a matching/],
    [`${start}\n${start}\n${end}`, /docs\/PAGE\.md:2: nested.*line 1/],
    [`<!-- readme-sync:exclude modrnth -->\n${end}`, /:1: unknown platform "modrnth"/],
    [`<!-- readme-sync:exlude -->\n${end}`, /:1: unknown marker readme-sync:exlude/],
    [`${start}\n<!-- readme-sync:end modrinth -->`, /:2: .*does not accept arguments/],
    [`text ${start}\n${end}`, /:1: malformed/],
    [`${start} hidden ${end}`, /:1: malformed/],
    [`<!-- readme-sync: exclude -->\n${end}`, /:1: malformed/],
  ]) {
    assert.throws(() => filterReadme(readme, 'CurseForge', 'docs/PAGE.md'), message);
  }
});

const bothServices = {
  'modrinth-api-key': 'modrinth-secret',
  'modrinth-project-id': 'example-project',
  'curseforge-api-key': 'curse-secret',
  'curseforge-project-id': '12345',
};

test('uploads a separately filtered README to each service', async () => {
  const bodies = {};

  await withInputs(bothServices, () => run({
    emitCommand: () => {},
    log: () => {},
    readFile: async () => 'A\n<!-- readme-sync:exclude modrinth -->\nB\n<!-- readme-sync:end -->\n',
    fetchImpl: successfulFetch((url, options) => {
      if (url.startsWith(MODRINTH_API)) {
        bodies.modrinth = JSON.parse(options.body).body;
      } else {
        bodies.curseforge = JSON.parse(options.body.get('metadata')).description;
      }
    }),
  }));

  assert.deepEqual(bodies, { modrinth: 'A\n', curseforge: 'A\nB\n' });
});

test('uploads nothing when markers are invalid or a platform has no content left', async () => {
  for (const [readme, message] of [
    ['A\n<!-- readme-sync:exclude -->\nB', /never closed/],
    ['<!-- readme-sync:exclude modrinth -->\nA\n<!-- readme-sync:end -->\n', /no content left for Modrinth/],
  ]) {
    await withInputs(bothServices, () => assert.rejects(run({
      emitCommand: () => {},
      log: () => {},
      readFile: async () => readme,
      fetchImpl: () => assert.fail('fetch should not be called'),
    }), message));
  }
});
