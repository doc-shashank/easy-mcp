'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const path = require('node:path');
const fs = require('node:fs');

const { extractFileOutline, resolveToolPathArg } = require('../../server/tools/shared/fs-helpers');
const { createPathGuard } = require('../../server/security');
const { createTestRegistry, createTempDir, writeFiles } = require('../helpers/workspace');

describe('extractFileOutline across supported languages', () => {
  it('extracts symbols accurately for JSON, Markdown, Python, Go, Rust, C#, .csproj/.sln, Java, C++, SQL, YAML, and fallback', () => {
    const jsonOut = extractFileOutline('{\n  "name": "demo",\n  "nested": {\n    "inner": 1\n  },\n  "scripts": {}\n}\n', 'package.json');
    assert.deepEqual(jsonOut.symbols, ['2: "name"', '3-5: "nested"', '6: "scripts"']);

    const mdOut = extractFileOutline('# Top\n```md\n# Ignored Inside Fence\n```\n## Section\n', 'README.md');
    assert.deepEqual(mdOut.symbols, ['1-5: # Top', '5: ## Section']);

    const pyOut = extractFileOutline('class Service:\n  async def run(self):\n    pass\ndef helper():\n  return 1\n', 'service.py');
    assert.equal(pyOut.symbols.length, 3);
    assert.match(pyOut.symbols[0], /class Service/);
    assert.match(pyOut.symbols[1], /async def run/);

    const goOut = extractFileOutline('package main\ntype Server struct {\n}\nfunc (s *Server) Start() {\n}\n', 'main.go');
    assert.equal(goOut.symbols.length, 2);
    assert.match(goOut.symbols[0], /type Server struct/);

    const rsOut = extractFileOutline('pub struct App {\n}\npub async fn serve() {\n}\n', 'lib.rs');
    assert.equal(rsOut.symbols.length, 2);
    assert.match(rsOut.symbols[1], /pub async fn serve/);

    const csOut = extractFileOutline([
      'namespace Demo.App;',
      'public class UsersController {',
      '  [HttpGet("list")]',
      '  public async Task<string> GetAll() {',
      '    if (true) return "";',
      '  }',
      '  public string Name { get; set; }',
      '}'
    ].join('\n'), 'UsersController.cs');
    assert.equal(csOut.symbols.length, 5);
    assert.equal(csOut.symbols.some(s => /if \(true\)/.test(s)), false);

    const csprojOut = extractFileOutline('<Project>\n  <TargetFramework>net8.0</TargetFramework>\n  <PackageReference Include="Serilog" />\n</Project>\n', 'App.csproj');
    assert.equal(csprojOut.symbols.length, 2);

    const slnOut = extractFileOutline('Microsoft Visual Studio Solution File\nProject("{FAE}") = "App", "App.csproj", "{1}"\nEndProject\n', 'App.sln');
    assert.equal(slnOut.symbols.length, 1);

    const javaOut = extractFileOutline('package com.demo;\npublic class Auth {\n  public String login() {\n    return "ok";\n  }\n}\n', 'Auth.java');
    assert.equal(javaOut.symbols.length, 3);

    const cppOut = extractFileOutline('#define MAX_N 10\nnamespace core {\nclass Engine {\n};\nint compute(int x) {\n  if (x > 0) return x;\n}\n', 'engine.cpp');
    assert.equal(cppOut.symbols.length, 4);

    const sqlOut = extractFileOutline('CREATE TABLE users (id INT);\nCREATE OR REPLACE VIEW active_users AS SELECT * FROM users;\n', 'schema.sql');
    assert.equal(sqlOut.symbols.length, 2);

    const ymlOut = extractFileOutline('services:\n  web:\n    image: node\nvolumes:\n', 'compose.yaml');
    assert.deepEqual(ymlOut.symbols, ['1-3: services:', '4: volumes:']);

    const fallbackOut = extractFileOutline('module Helper\nclass Runner\n', 'helper.rb');
    assert.equal(fallbackOut.symbols.length, 2);

    // Explicit maxChars = 0 must enforce a 0-char budget rather than falling back to 15000
    const zeroOut = extractFileOutline('function alpha() {}\nfunction beta() {}\n', 'demo.js', 0);
    assert.deepEqual(zeroOut.symbols, []);
    assert.equal(zeroOut.truncated, true);
  });

  it('resolveToolPathArg resolves non-alias @scope paths relative to baseDir while keeping mounted @alias roots', (t) => {
    const rootDir = createTempDir(t, 'emcp-scope-root-');
    const extraDir = createTempDir(t, 'emcp-scope-extra-');
    writeFiles(rootDir, {
      'packages/web/@myorg/foo.test.js': 'test\n'
    });
    writeFiles(extraDir, {
      'bar.test.js': 'extra\n'
    });
    const pg = createPathGuard({
      getProjectRoot: () => rootDir,
      getExtraRoots: () => [{ alias: 'shared', path: extraDir, readOnly: false }],
      isSkipJail: () => false,
      isDisableShell: () => true,
      isProtectSecrets: () => true
    });
    const webDir = path.join(rootDir, 'packages', 'web');
    const scoped = resolveToolPathArg(pg, '@myorg/foo.test.js', 'paths', { baseDir: webDir, cwd: webDir });
    assert.equal(scoped.displayRel, 'packages/web/@myorg/foo.test.js');
    assert.equal(scoped.cliArg, '@myorg/foo.test.js');

    const mounted = resolveToolPathArg(pg, '@shared/bar.test.js', 'paths', { baseDir: webDir, cwd: webDir });
    assert.equal(mounted.displayRel, '@shared/bar.test.js');
    assert.equal(fs.realpathSync(mounted.abs).toLowerCase(), fs.realpathSync(path.join(extraDir, 'bar.test.js')).toLowerCase());
  });
});

describe('prompts and resources coverage', () => {
  it('generates review-diff and project-tour prompts with extra roots and rejects missing/unknown prompts', async (t) => {
    const extraDir = createTempDir(t, 'emcp-pr-extra-');
    const { registry } = createTestRegistry(t, {
      files: {
        'Demo.sln': 'Project("{FAE}") = "Demo", "Demo.csproj", "{1}"\n',
        'Demo.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
        'notes.txt': 'hello\n'
      },
      extraRoots: [{ alias: 'docs', path: extraDir, readOnly: true }]
    });

    const revPlain = await registry.getPrompt('review-diff', {});
    assert.match(revPlain.messages[0].content.text, /git\(action: "diff"\)/);

    const revFocus = await registry.getPrompt('review-diff', { focus: 'security' });
    assert.match(revFocus.messages[0].content.text, /Pay special attention to: security\./);

    const tour = await registry.getPrompt('project-tour', {});
    assert.match(tour.messages[0].content.text, /project_summary/);
    assert.match(tour.messages[0].content.text, /@docs \(read-only\)/);

    await assert.rejects(() => registry.getPrompt('find-bugs', {}), /Missing required prompt argument: path/);
    await assert.rejects(() => registry.getPrompt('nonexistent-prompt', {}), /Unknown prompt/);

    // listResources discovers .sln and .csproj files with proper MIME types
    const resList = await registry.listResources();
    const csprojItem = resList.find(r => r.name === 'Demo.csproj');
    const slnItem = resList.find(r => r.name === 'Demo.sln');
    assert.ok(csprojItem);
    assert.equal(csprojItem.mimeType, 'application/xml');
    assert.ok(slnItem);

    // readResource error paths
    await assert.rejects(() => registry.readResource('easymcp://workspace/file/%E0%A4%A'), /Invalid resource URI encoding/);
    await assert.rejects(() => registry.readResource('easymcp://workspace/file/   '), /Resource file path is empty/);
    await assert.rejects(() => registry.readResource('easymcp://workspace/unknown'), /Resource not found/);
    await assert.rejects(() => registry.readResource('easymcp://workspace/file/does-not-exist.txt'), /not found|ENOENT/i);
  });

  it('rejects readResource when workspace has no active folder', async (t) => {
    const { registry } = createTestRegistry(t, { dir: '' });
    assert.deepEqual(await registry.listResources(), []);
    await assert.rejects(() => registry.readResource('easymcp://workspace/summary'), /No active folder/);
  });
});
