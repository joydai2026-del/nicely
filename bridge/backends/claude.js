'use strict';
// Claude Code CLI in print mode. Flags checked against `claude --help` of
// v2.1.322. Prompt goes on stdin. No user or email text
// is ever put on the command line.

const { runChild, RunError } = require('../lib/run');
const { resolveBinary, childEnv } = require('../lib/paths');

// Fixed text only. The real instructions and the data go on stdin.
const SYSTEM = 'You are an email writing assistant. You have no tools. Follow the instructions in the user message and reply with the email text only.';

function args(model) {
  return [
    '-p', // print mode: answer and exit
    '--model', model,
    '--output-format', 'text',
    '--system-prompt', SYSTEM, // replaces the default system prompt
    '--tools', '', // "" disables all built-in tools
    '--strict-mcp-config', // with no --mcp-config: no MCP servers at all
    '--safe-mode', // no CLAUDE.md, skills, plugins, hooks, MCP servers, custom agents
    '--setting-sources', '', // load no user/project/local settings files
    '--disable-slash-commands',
    '--no-session-persistence', // nothing saved to disk
    '--permission-prompts', 'none', // anything that would prompt is denied
  ];
}

function binary(ctx = {}) {
  return resolveBinary('claude', { override: ctx.paths && ctx.paths.claude, env: ctx.env });
}

function classify(text) {
  if (/not logged in|log ?in|authenticate|oauth|unauthori[sz]ed|\/login/i.test(text)) {
    return { code: 'NOT_SIGNED_IN', fix: 'Click "Sign in to Claude" below. Or in Terminal run: claude auth login  then try again.' };
  }
  if (/usage limit|rate limit|quota/i.test(text)) return { code: 'LIMIT', fix: 'Your Claude plan limit is reached. Wait, or switch to another model.' };
  return { code: 'BACKEND_FAILED', fix: 'Try again, or switch to another model.' };
}

module.exports = {
  id: 'claude',
  label: 'Claude (Claude Code CLI)',
  local: false,
  defaultModel: 'haiku',
  args,
  SYSTEM,

  async check(ctx = {}) {
    const bin = binary(ctx);
    if (!bin) return { ok: false, detail: 'The claude command was not found. Install Claude Code, or set paths.claude in ~/.config/jotmail/config.json.' };
    return { ok: true, detail: `Found ${bin}. Sign-in is checked on first use.`, path: bin };
  },

  async generate({ prompt, model, signal, timeoutMs = 120000 }, ctx = {}) {
    const bin = binary(ctx);
    if (!bin) throw new RunError('BACKEND_UNAVAILABLE', 'The claude command was not found.', { fix: 'Install Claude Code, or set paths.claude in ~/.config/jotmail/config.json.' });
    const input = `${prompt.system}\n\n=====\n\n${prompt.user}`;
    try {
      const r = await runChild({
        bin,
        args: args(model || this.defaultModel),
        input,
        cwd: ctx.scratchDir,
        env: childEnv(bin, ctx.env),
        timeoutMs,
        signal,
        spawnImpl: ctx.spawnImpl,
      });
      const out = r.stdout.trim();
      if (!out) throw new RunError('BACKEND_FAILED', 'Claude returned an empty reply.');
      return out;
    } catch (e) {
      if (e.code === 'BACKEND_FAILED' && (e.stdout || e.stderr)) {
        const msg = `${e.stdout || ''}\n${e.stderr || ''}`.trim().split('\n').slice(-3).join(' ').slice(0, 300);
        const c = classify(msg);
        // Signed out: a plain sentence, not the CLI's raw text.
        throw new RunError(c.code, c.code === 'NOT_SIGNED_IN' ? 'Claude is not signed in, or the sign-in expired.' : `Claude CLI: ${msg}`, { fix: c.fix });
      }
      throw e;
    }
  },
};
