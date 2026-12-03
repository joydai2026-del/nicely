'use strict';
// Codex CLI `codex exec`. Flags checked against `codex exec --help` and
// `codex features list` of 0.162.1. Prompt on stdin ("-").

const { execFile } = require('node:child_process');
const { runChild, RunError } = require('../lib/run');
const { resolveAll, childEnv, parseVersion, compareVersions } = require('../lib/paths');

// Features that give the agent a way to act. All turned off.
const DISABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'shell_snapshot',
  'apps',
  'plugins',
  'multi_agent',
  'image_generation',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'memories',
  'hooks',
  'view_image',
  'goals',
  'skill_search',
  'tool_suggest',
  'code_mode_host', // with this off, the "exec" code tool fails closed
  'sleep_tool',
];

function args(model, cwd) {
  const a = [
    'exec',
    '--ephemeral', // no session files
    '--skip-git-repo-check',
    '--ignore-user-config', // do not load ~/.codex/config.toml (auth still works)
    '--ignore-rules', // no execpolicy .rules files
    '-s', 'read-only', // sandbox: read-only, even if a tool slipped through
    '-c', 'approval_policy="never"', // never stop to ask
    '-c', 'mcp_servers={}', // no MCP servers
    '-c', 'web_search="disabled"',
    '-c', 'model_reasoning_effort="low"',
    '-c', 'suppress_unstable_features_warning=true',
  ];
  for (const f of DISABLED_FEATURES) a.push('--disable', f);
  if (model) a.push('-m', model);
  a.push('--color', 'never', '--json', '-C', cwd, '-');
  return a;
}

let cachedBin = null;

function versionOf(bin, env) {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { env, timeout: 5000 }, (err, stdout) => resolve(err ? null : parseVersion(stdout)));
  });
}

// Several codex installs can exist; use the newest one unless a path is set.
async function binary(ctx = {}) {
  const override = ctx.paths && ctx.paths.codex;
  if (override) return resolveAll('codex', { override })[0] || null;
  if (cachedBin) return cachedBin;
  const all = resolveAll('codex', { env: ctx.env });
  let best = null;
  let bestV = null;
  for (const b of all) {
    const v = await versionOf(b, childEnv(b, ctx.env));
    if (v && (!bestV || compareVersions(v, bestV) > 0)) {
      best = b;
      bestV = v;
    }
  }
  cachedBin = best;
  return best;
}

// Read the JSONL event stream. Return the last agent message. Count any
// item that is not a plain message (a tool call would show up here).
function parseEvents(stdout) {
  let text = '';
  const otherItems = [];
  let error = '';
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'item.completed' && ev.item) {
      if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') text = ev.item.text;
      // "error" items are config warnings; anything else (command_execution,
      // mcp_tool_call, file_change, web_search, ...) is a tool action.
      else if (ev.item.type !== 'reasoning' && ev.item.type !== 'error') otherItems.push(ev.item.type);
    }
    if (ev.type === 'error' || ev.type === 'turn.failed') error = (ev.message || (ev.error && ev.error.message) || 'error').toString();
  }
  return { text, otherItems, error };
}

// The turn is over once a complete "turn.completed" line is in the output.
// Everything parseEvents needs (the message, any tool item) comes before it.
function turnDone(stdout) {
  // slice(0, -1): only lines that are complete (end with a newline).
  return stdout.split('\n').slice(0, -1).some((l) => {
    if (!l.includes('"turn.completed"')) return false;
    try {
      return JSON.parse(l).type === 'turn.completed';
    } catch {
      return false;
    }
  });
}

function classify(text) {
  if (/not logged in|log ?in|authenticat|unauthori[sz]ed|401/i.test(text)) return { code: 'NOT_SIGNED_IN', fix: 'Click "Sign in to Codex" below. Or in Terminal run: codex login  then try again.' };
  if (/usage limit|rate limit|quota/i.test(text)) return { code: 'LIMIT', fix: 'Your Codex plan limit is reached. Wait, or switch to another model.' };
  return { code: 'BACKEND_FAILED', fix: 'Try again, or switch to another model.' };
}

module.exports = {
  id: 'codex',
  label: 'Codex (Codex CLI)',
  local: false,
  defaultModel: '',
  args,
  parseEvents,
  turnDone,
  DISABLED_FEATURES,
  _resetCache() {
    cachedBin = null;
  },

  async check(ctx = {}) {
    const bin = await binary(ctx);
    if (!bin) return { ok: false, detail: 'The codex command was not found. Install Codex CLI, or set paths.codex in ~/.config/jotmail/config.json.' };
    return { ok: true, detail: `Found ${bin}. Sign-in is checked on first use.`, path: bin };
  },

  async generate({ prompt, model, signal, timeoutMs = 120000 }, ctx = {}) {
    const bin = await binary(ctx);
    if (!bin) throw new RunError('BACKEND_UNAVAILABLE', 'The codex command was not found.', { fix: 'Install Codex CLI, or set paths.codex in ~/.config/jotmail/config.json.' });
    const input = `${prompt.system}\n\n=====\n\n${prompt.user}`;
    let r;
    try {
      r = await runChild({
        bin,
        args: args(model || this.defaultModel, ctx.scratchDir),
        input,
        cwd: ctx.scratchDir,
        env: childEnv(bin, ctx.env),
        timeoutMs,
        signal,
        spawnImpl: ctx.spawnImpl,
        doneWhen: turnDone,
      });
    } catch (e) {
      if (e.code === 'BACKEND_FAILED') {
        const parsed = parseEvents(e.stdout || '');
        const msg = (parsed.error || `${e.stderr || ''}`.trim().split('\n').slice(-3).join(' ')).slice(0, 300);
        const c = classify(msg);
        throw new RunError(c.code, c.code === 'NOT_SIGNED_IN' ? 'Codex is not signed in, or the sign-in expired.' : `Codex CLI: ${msg || 'failed'}`, { fix: c.fix });
      }
      throw e;
    }
    const { text, otherItems, error } = parseEvents(r.stdout);
    if (otherItems.length) {
      // Should never happen with the flags above. Refuse the result.
      throw new RunError('BACKEND_FAILED', `Codex tried to use a tool (${otherItems.join(', ')}). Result refused.`, { fix: 'Update Nicely or switch to another model.' });
    }
    if (!text.trim()) throw new RunError('BACKEND_FAILED', `Codex returned no message${error ? `: ${error.slice(0, 200)}` : '.'}`);
    return text;
  },
};
