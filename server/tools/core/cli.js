'use strict';

const path = require('path');
const { formatWrappedCommandOutput } = require('../shared/output');

const tools = [
    {
      name: 'available_paths',

      friendlyName: "Available CLI Paths",

      summary: "List configured local CLI executables, modes, paths, and live REPL session status.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const cnt = m.count != null ? Number(m.count) : null;
      return cnt != null ? `Listed CLI paths (${cnt} tool${cnt === 1 ? '' : 's'})` : 'Listed available CLI paths';

      },
      category: 'CLI',
      profileKinds: ['cli_restricted'],
      description: 'List all allowlisted local CLI executables configured in the active CLI Sandbox profile, including each identifier, executable path, parent directory, execution mode (oneshot/repl/auto), default args, disk availability, and live REPL session status.',
      inputSchema: {
        type: 'object',
        properties: {
          include_status: {
            type: 'boolean',
            description: 'Check binary availability on disk and include live REPL session status (default true).'
          }
        }
      },
      async run({ include_status } = {}, _ctx, deps) {
        const profile = deps.resolveActiveProfile();
        const projectRoot = deps.getProjectRoot();
        const checkStatus = include_status !== false;
        const allEntries = Array.isArray(profile.cliTools) ? profile.cliTools : [];
        const enabledEntries = allEntries.filter(e => e && e.enabled !== false);
        const header = [
          `Active folder: ${projectRoot}`,
          `Active profile: ${profile.name} (${enabledEntries.length} CLI tool${enabledEntries.length === 1 ? '' : 's'} configured)`
        ];
        if (!enabledEntries.length) {
          const text = [
            ...header,
            '',
            'No enabled CLI tools are configured in this profile yet. Open the left-side Profiles panel in the Easy MCP dashboard to add allowlisted CLI executable paths.'
          ].join('\n');
          return {
            text: deps.redactSecrets(text),
            meta: { profileId: profile.id, count: 0, tools: [] }
          };
        }
        const rows = [];
        const metaTools = [];
        for (const entry of enabledEntries) {
          const diskStatus = checkStatus ? await deps.cliRunner.checkEntryStatus(entry) : 'unchecked';
          const session = checkStatus ? deps.cliRunner.getSessionFor(profile.id, entry.identifier) : null;
          let replStatus = 'none';
          if (session) {
            const idleSec = Math.max(0, Math.floor((Date.now() - session.lastActivityAt) / 1000));
            replStatus = `running (pid ${session.pid}, idle ${idleSec}s${session.unresponsive ? ', unresponsive' : ''})`;
          }
          const dir = path.dirname(entry.executablePath);
          const parts = [
            `- identifier: ${entry.identifier}`,
            `  executable_path: ${entry.executablePath}`,
            `  directory: ${dir}`,
            `  mode: ${entry.mode || 'oneshot'}`
          ];
          if (Array.isArray(entry.defaultArgs) && entry.defaultArgs.length) {
            parts.push(`  default_args: ${JSON.stringify(entry.defaultArgs)}`);
          }
          if (checkStatus) {
            parts.push(`  status: ${diskStatus}`);
            parts.push(`  repl_session: ${replStatus}`);
          }
          if (entry.description) {
            parts.push(`  description: ${entry.description}`);
          }
          rows.push(parts.join('\n'));
          metaTools.push({
            identifier: entry.identifier,
            executablePath: entry.executablePath,
            directory: dir,
            mode: entry.mode || 'oneshot',
            status: diskStatus,
            replRunning: !!session,
            pid: session ? session.pid : null
          });
        }
        const text = deps.redactSecrets(`${header.join('\n')}\n\n${rows.join('\n\n')}`);
        return {
          text,
          meta: { profileId: profile.id, count: enabledEntries.length, tools: metaTools }
        };
      }
    },
    {
      name: 'execute',

      friendlyName: "Execute Allowlisted CLI",

      summary: "Run an allowlisted local CLI tool in one-shot, persistent REPL, or auto mode.",

      cliExec: true,

      annotations: {"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const id = m.identifier || a.identifier || '(unknown)';
      const act = m.action || a.action || 'run';
      if (act === 'session_status') return `CLI status: ${id}`;
      if (act === 'reset_session') return `Reset CLI REPL: ${id}`;
      if (act === 'close_session') return `Closed CLI REPL: ${id}`;
      const cmdPreview = a.command
        ? String(a.command).split(/\r?\n/)[0].slice(0, 60)
        : (Array.isArray(a.args) && a.args.length ? a.args.join(' ').slice(0, 60) : '');
      return `CLI ${id}${cmdPreview ? ': ' + cmdPreview : ''}`;

      },
      category: 'CLI',
      profileKinds: ['cli_restricted'],
      profileExec: true,
      description: 'Execute an allowlisted local CLI tool in the active CLI Sandbox profile (oneshot, persistent REPL, or auto mode). Call available_paths first to see configured identifiers. Slow oneshot runs automatically detach to background_job (default 10s, max 25s) — poll background_job(action: "status", id) instead of re-running.',
      inputSchema: {
        type: 'object',
        properties: {
          identifier: {
            type: 'string',
            minLength: 1,
            description: 'Identifier of an enabled CLI tool configured in the active CLI Sandbox profile (see available_paths).'
          },
          action: {
            type: 'string',
            enum: ['run', 'session_status', 'reset_session', 'close_session'],
            description: 'Execution action: "run" (default), "session_status", "reset_session", or "close_session".'
          },
          args: {
            type: 'array',
            maxItems: 64,
            items: {
              type: 'string',
              description: 'Single-line argument string without NUL bytes.'
            },
            description: 'Preferred argv array for oneshot calls or initial REPL spawn arguments.'
          },
          command: {
            type: 'string',
            description: 'In repl mode (or active auto REPL session), text sent to stdin. In oneshot mode (when args is omitted), tokenized safely without a shell.'
          },
          input: {
            type: 'string',
            description: 'Optional stdin payload for oneshot execution (written once and closed).'
          },
          timeout_ms: {
            type: 'number',
            minimum: 1000,
            maximum: 300000,
            description: 'Hard per-call timeout in milliseconds (1000–300000).'
          },
          detach_after_ms: {
            type: 'number',
            minimum: 100,
            maximum: 25000,
            description: 'Milliseconds before auto-detaching a slow oneshot run to background_job (1000–25000, default 10000; cannot be disabled; ignored in repl mode).'
          },
          max_output_chars: {
            type: 'integer',
            minimum: 2000,
            maximum: 60000,
            description: 'Maximum output characters returned before diagnostic-preserving slicing (2000–60000, default 20000).'
          },
          force: {
            type: 'boolean',
            description: 'Bypass duplicate-command coalescing and force a fresh oneshot run.'
          }
        },
        required: ['identifier']
      },
      async run({ identifier, action = 'run', args, command, input, timeout_ms, detach_after_ms, max_output_chars, force } = {}, ctx = {}, deps) {
        const profile = deps.resolveActiveProfile();
        const reqId = String(identifier || '').trim();
        const cliTools = Array.isArray(profile.cliTools) ? profile.cliTools : [];
        const entry = cliTools.find(e => e && e.enabled !== false && String(e.identifier || '').toLowerCase() === reqId.toLowerCase());
        if (!entry) {
          const disabledMatch = cliTools.find(e => e && e.enabled === false && String(e.identifier || '').toLowerCase() === reqId.toLowerCase());
          if (disabledMatch) {
            throw new Error(`CLI tool "${disabledMatch.identifier}" is currently disabled in profile "${profile.name}".`);
          }
          const avail = cliTools.filter(e => e && e.enabled !== false).map(e => e.identifier);
          throw new Error(
            avail.length
              ? `Unknown CLI identifier "${reqId}". Available identifiers: ${avail.join(', ')}.`
              : `Unknown CLI identifier "${reqId}". No CLI tools are enabled in profile "${profile.name}" — call available_paths or configure tools in the Profiles panel.`
          );
        }
        if (Array.isArray(args)) {
          for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (typeof a !== 'string' || /[\r\n\0]/.test(a)) {
              throw new Error(`Invalid args[${i}]: arguments must be single-line strings without NUL bytes`);
            }
          }
        }
        return await deps.cliRunner.executeCli(profile, entry, {
          action,
          args,
          command,
          input,
          timeoutMs: timeout_ms,
          detachAfterMs: detach_after_ms,
          maxOutputChars: max_output_chars,
          force: !!force,
          ctx
        });
      }
    }
];

module.exports = { tools };
