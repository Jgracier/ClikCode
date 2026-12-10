/** Failures that are swallowed on purpose are written down (runtime/lifecycle-log.ts swallowed/quiet/fallback)
 * or say why they need not be. This keeps it so: a catch that does nothing -- empty, `() => undefined`,
 * or a body of comments alone -- either records the error or carries `fail-open-ok: <reason>`; and a
 * `.catch(() => value)` (or `.then(ok, () => value)`) that answers a stand-in value with no call in it --
 * nothing logged, nothing counted -- uses `fallback(area, value)` or carries `fallback-ok: <reason>`; and a
 * `catch { return false; }` (a catch clause that answers -- a value, a flag, a skip -- with no call and no rethrow)
 * is a Check when it feeds a decision (runtime/lifecycle-log.ts), logged otherwise, or carries the same tag.
 * Parsed, not matched by line: a comment is no longer enough on its own, and code in a string (a
 * script run in another process) is not code here. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = join(process.cwd(), 'src');

/** The logger and its own imports: nothing there can record, so a swallow there is tagged. */
const CANNOT_RECORD = new Set([
  'runtime/lifecycle-log.ts', 'runtime/redact.ts', 'session/store/paths.ts', 'agent/computer/secret-scrubber.ts', 'agent/computer/shared-state.ts',
]);

const TAG = /(?:fail-open-ok|fallback-ok):\s*\S/;

/** Fallbacks not yet logged and counted, by file, outside the areas done (session, service, worker, ide, turn,
 * harness). A ratchet: a file may only go down, and one fixed comes off this list. */
const FALLBACKS_LEFT: Readonly<Record<string, number>> = {
  'agent/computer/browser-host.ts': 5,
  'agent/computer/browser-janitor.ts': 1,
  'agent/computer/browser-lane.ts': 1,
  'agent/computer/browser-launch.ts': 1,
  'agent/computer/browser-use-cloud.ts': 1,
  'agent/computer/browser.ts': 7,
  'agent/computer/browsers-overview.ts': 6,
  'agent/computer/captcha-log.ts': 1,
  'agent/computer/captcha-model.ts': 2,
  'agent/computer/captcha-subscription.ts': 1,
  'agent/computer/clipboard-watch.ts': 1,
  'agent/computer/credential-vault.ts': 8,
  'agent/computer/downloads.ts': 1,
  'agent/computer/driver-install.ts': 8,
  'agent/computer/egress-host.ts': 1,
  'agent/computer/egress.ts': 1,
  'agent/computer/email-api.ts': 4,
  'agent/computer/email-consent.ts': 3,
  'agent/computer/google-popup.ts': 4,
  'agent/computer/handoff-desk-store.ts': 1,
  'agent/computer/human-check-awswaf.ts': 1,
  'agent/computer/human-check-geetest.ts': 10,
  'agent/computer/human-check-hcaptcha.ts': 4,
  'agent/computer/human-check-inpage.ts': 9,
  'agent/computer/human-check.ts': 10,
  'agent/computer/key-check.ts': 1,
  'agent/computer/keygrab-live.ts': 2,
  'agent/computer/keygrab-park.ts': 1,
  'agent/computer/keygrab.ts': 2,
  'agent/computer/network-recordings.ts': 2,
  'agent/computer/notices.ts': 2,
  'agent/computer/oauth-consent.ts': 20,
  'agent/computer/page-choose.ts': 8,
  'agent/computer/page-control.ts': 16,
  'agent/computer/page-environment.ts': 1,
  'agent/computer/page-refs.ts': 2,
  'agent/computer/password-page.ts': 1,
  'agent/computer/password-retry.ts': 3,
  'agent/computer/profiles.ts': 1,
  'agent/computer/recipe-recorder.ts': 1,
  'agent/computer/recipe-tools.ts': 1,
  'agent/computer/secret-destinations.ts': 4,
  'agent/computer/signup-login.ts': 1,
  'agent/computer/signup-recipes.ts': 2,
  'agent/computer/sms-code.ts': 1,
  'agent/computer/tab-registry.ts': 6,
  'agent/computer/video-recordings.ts': 1,
  'agent/computer/why-blank.ts': 1,
  'agent/context.ts': 1,
  'agent/headless/activity.ts': 1,
  'agent/headless/computer-mcp.ts': 1,
  'agent/headless/run.ts': 1,
  'agent/lsp/servers.ts': 2,
  'agent/mcp/import.ts': 2,
  'agent/mcp/oauth.ts': 3,
  'agent/mcp/transport.ts': 1,
  'agent/skills.ts': 1,
  'agent/tools/clikdeploy-step-up.ts': 1,
  'agent/tools/computer-web.ts': 37,
  'agent/tools/lsp.ts': 2,
  'agent/tools/store-secret.ts': 1,
  'agent/workspace-trust.ts': 1,
  'agent/worktree.ts': 3,
  'commands/account.ts': 2,
  'commands/ai/provider-switch.ts': 1,
  'commands/clikdeploy-mcp-serve.ts': 1,
  'commands/computer-driver.ts': 1,
  'commands/computer-ops.ts': 4,
  'commands/computer-tool-client.ts': 2,
  'commands/mcp.ts': 1,
  'gateway/agent-session.ts': 2,
  'gateway/login/vendor-sign-in.ts': 2,
  'local-models/discover.ts': 2,
  'local-models/gpu-reach.ts': 1,
  'local-models/index.ts': 4,
  'local-models/lifecycle.ts': 3,
  'local-models/models.ts': 1,
  'local-models/runtime.ts': 2,
  'local-models/tuned.ts': 1,
  'remote/connection.ts': 1,
  'remote/info.ts': 1,
  'remote/move-terminal.ts': 3,
  'remote/peer.ts': 2,
  'remote/self-update.ts': 3,
  'remote/terminal-chat.ts': 4,
  'runtime/toolbox.ts': 2,
  'search/embedder.ts': 1,
  'search/vectors.ts': 1,
  'tui/pickers/native-discovery.ts': 1,
  'tui/slash/handlers/model.ts': 1,
  'tui/slash/workspace.ts': 3,
};

/** Catch clauses that answer something -- a value, a flag, a skip -- with no call and no rethrow, by file, as of
 * the day this rule came in. A ratchet: a file may only go down, and one fixed comes off this list. */
const CATCHES_LEFT: Readonly<Record<string, number>> = {
  'agent/command-classifier.ts': 1,
  'agent/computer/browser-host.ts': 5,
  'agent/computer/browser-janitor.ts': 4,
  'agent/computer/browser-launch.ts': 1,
  'agent/computer/browser-use-cloud.ts': 3,
  'agent/computer/browser.ts': 8,
  'agent/computer/browsers-overview.ts': 2,
  'agent/computer/captcha-log.ts': 4,
  'agent/computer/captcha-model.ts': 2,
  'agent/computer/card-rule.ts': 3,
  'agent/computer/clipboard-watch.ts': 1,
  'agent/computer/credential-vault.ts': 7,
  'agent/computer/document-text.ts': 1,
  'agent/computer/download-capture.ts': 2,
  'agent/computer/downloads.ts': 2,
  'agent/computer/driver-actions.ts': 1,
  'agent/computer/driver-install.ts': 3,
  'agent/computer/driver-results.ts': 1,
  'agent/computer/driver.ts': 1,
  'agent/computer/egress-host.ts': 3,
  'agent/computer/egress.ts': 4,
  'agent/computer/email-api.ts': 2,
  'agent/computer/email-consent.ts': 1,
  'agent/computer/email-consumed.ts': 1,
  'agent/computer/email-links.ts': 1,
  'agent/computer/google-popup.ts': 1,
  'agent/computer/handoff-desk-store.ts': 2,
  'agent/computer/handoff-desk.ts': 2,
  'agent/computer/handoff-live.ts': 4,
  'agent/computer/handoff-serve.ts': 1,
  'agent/computer/hot-tools.ts': 4,
  'agent/computer/human-check-arkose.ts': 3,
  'agent/computer/human-check-geetest.ts': 4,
  'agent/computer/human-check-grid.ts': 4,
  'agent/computer/human-check-hands.ts': 3,
  'agent/computer/human-check-inpage.ts': 3,
  'agent/computer/human-check.ts': 8,
  'agent/computer/human-input.ts': 1,
  'agent/computer/key-check.ts': 5,
  'agent/computer/keygrab-explore.ts': 2,
  'agent/computer/keygrab-live.ts': 5,
  'agent/computer/keygrab-park.ts': 2,
  'agent/computer/keygrab.ts': 4,
  'agent/computer/login-fields.ts': 1,
  'agent/computer/login-page.ts': 4,
  'agent/computer/network-capture.ts': 1,
  'agent/computer/network-recordings.ts': 2,
  'agent/computer/network-trace.ts': 4,
  'agent/computer/notices.ts': 1,
  'agent/computer/oauth-authorization.ts': 3,
  'agent/computer/oauth-consent.ts': 6,
  'agent/computer/page-choose.ts': 1,
  'agent/computer/page-control.ts': 1,
  'agent/computer/parking.ts': 1,
  'agent/computer/password-page.ts': 1,
  'agent/computer/password-policy.ts': 1,
  'agent/computer/password-reset.ts': 1,
  'agent/computer/password-retry.ts': 1,
  'agent/computer/recipe-recorder.ts': 2,
  'agent/computer/recipe-tools.ts': 2,
  'agent/computer/recovery-codes.ts': 1,
  'agent/computer/secret-destinations.ts': 4,
  'agent/computer/secret-finder.ts': 1,
  'agent/computer/sensitive-fields.ts': 2,
  'agent/computer/settings.ts': 10,
  'agent/computer/signup-login.ts': 4,
  'agent/computer/signup-recipes.ts': 4,
  'agent/computer/site-notes.ts': 1,
  'agent/computer/sms-code.ts': 2,
  'agent/computer/tab-registry.ts': 4,
  'agent/computer/vault-sync.ts': 1,
  'agent/computer/video-recordings.ts': 1,
  'agent/computer/why-blank.ts': 2,
  'agent/context.ts': 1,
  'agent/conversation.ts': 1,
  'agent/headless/computer-mcp.ts': 2,
  'agent/mcp/chat-clikdeploy-key.ts': 2,
  'agent/mcp/clikdeploy-session.ts': 1,
  'agent/mcp/config.ts': 2,
  'agent/mcp/import.ts': 5,
  'agent/mcp/oauth.ts': 3,
  'agent/models/openai-client.ts': 1,
  'agent/permissions.ts': 1,
  'agent/plugins.ts': 1,
  'agent/sandbox.ts': 1,
  'agent/shell-changes.ts': 2,
  'agent/skills.ts': 1,
  'agent/tools/apply-patch.ts': 1,
  'agent/tools/computer-web.ts': 11,
  'agent/tools/fs-helpers.ts': 1,
  'agent/tools/grep.ts': 2,
  'agent/tools/list-dir.ts': 1,
  'agent/tools/lsp.ts': 1,
  'agent/tools/notebook-gate.ts': 2,
  'agent/tools/notebook.ts': 2,
  'agent/tools/read-file.ts': 1,
  'agent/tools/send-login.ts': 1,
  'agent/tools/skill.ts': 3,
  'agent/tools/store-secret.ts': 1,
  'agent/tools/web-fetch.ts': 1,
  'agent/tools/web-search.ts': 2,
  'agent/turn-model-step.ts': 1,
  'agent/turn-runtime.ts': 1,
  'agent/turn-tools.ts': 3,
  'agent/worktree.ts': 1,
  'commands/clikdeploy-mcp-serve.ts': 1,
  'commands/gateway.ts': 1,
  'commands/logs.ts': 1,
  'commands/mcp-serve.ts': 1,
  'gateway/login/link-info.ts': 1,
  'gateway/login/url.ts': 1,
  'gateway/mcp.ts': 1,
  'harness/accounts/account-usage.ts': 1,
  'harness/accounts/acp-query.ts': 1,
  'harness/accounts/aider-discovery.ts': 1,
  'harness/accounts/api-key-identity.ts': 1,
  'harness/accounts/auth-files.ts': 5,
  'harness/accounts/cli-usage-probes.ts': 1,
  'harness/accounts/effort-choices.ts': 3,
  'harness/accounts/goose-discovery.ts': 2,
  'harness/accounts/hermes-discovery.ts': 2,
  'harness/accounts/mistral-vibe-identity.ts': 1,
  'harness/accounts/model-catalog.ts': 1,
  'harness/accounts/openclaw-discovery.ts': 1,
  'harness/accounts/opencode-discovery.ts': 2,
  'harness/accounts/profiles.ts': 2,
  'harness/accounts/vendor-identity.ts': 2,
  'harness/custom-acp.ts': 6,
  'harness/mcp-sign-in.ts': 2,
  'harness/protocol/activity-events.ts': 1,
  'harness/protocol/stderr-line.ts': 1,
  'harness/retired-mcp.ts': 1,
  'harness/subagent-read.ts': 1,
  'harness/transport/acp-mcp-servers.ts': 2,
  'harness/transport/handoff-work.ts': 1,
  'harness/transport/jsonrpc-peer.ts': 2,
  'harness/transport/native/install.ts': 4,
  'harness/transport/native/login.ts': 1,
  'harness/transport/native/mcp-config.ts': 1,
  'harness/transport/native/turn.ts': 1,
  'harness/transport/native/version-memo.ts': 1,
  'ide/bridge-choose.ts': 1,
  'ide/bridge.ts': 1,
  'local-models/catalog-source.ts': 1,
  'local-models/catalog.ts': 1,
  'local-models/discover.ts': 1,
  'local-models/hardware.ts': 5,
  'local-models/index.ts': 1,
  'local-models/lifecycle.ts': 4,
  'local-models/measure.ts': 1,
  'local-models/supervisor.ts': 2,
  'local-models/tuned.ts': 2,
  'remote/board-rows.ts': 1,
  'remote/chat-cache.ts': 1,
  'remote/connection.ts': 1,
  'remote/install.ts': 1,
  'remote/machines.ts': 1,
  'remote/peer.ts': 5,
  'remote/ssh.ts': 1,
  'remote/terminal-chat.ts': 1,
  'runtime/lifecycle-log.ts': 1,
  'runtime/machine-folder.ts': 2,
  'runtime/turn-latency.ts': 1,
  'search/hybrid.ts': 1,
  'search/vectors.ts': 2,
  'session/attachments.ts': 2,
  'session/conversation-summary.ts': 1,
  'session/discovery/titles.ts': 1,
  'session/discovery/transcript.ts': 1,
  'session/discovery/vendors/claude.ts': 1,
  'session/discovery/vendors/codex.ts': 2,
  'session/discovery/vendors/cursor.ts': 2,
  'session/discovery/vendors/gemini-store.ts': 2,
  'session/discovery/vendors/hermes-store.ts': 2,
  'session/discovery/vendors/pi.ts': 1,
  'session/discovery/vendors/sqlite-carry.ts': 2,
  'session/discovery/vendors/sqlite-openings.ts': 1,
  'session/discovery/vendors/stored-transcripts.ts': 1,
  'session/full-record.ts': 1,
  'session/list-watch.ts': 1,
  'session/move-chat.ts': 1,
  'session/store/chat-log.ts': 3,
  'session/store/locks.ts': 3,
  'session/store/paths.ts': 1,
  'session/store/records.ts': 1,
  'tui/option-picker.ts': 1,
  'tui/render/row-tags.ts': 1,
  'tui/slash/handlers/model.ts': 1,
  'turn/live-input.ts': 1,
  'turn/native-thread-continuity.ts': 1,
  'turn/parent-chain.ts': 1,
  'turn/resource-notes.ts': 1,
  'turn/turn-environment.ts': 3,
  'turn/vendor-process.ts': 1,
  'worker/cgroup-inspect.ts': 5,
  'worker/client.ts': 3,
  'worker/command-groups.ts': 4,
  'worker/conversation-tmp.ts': 1,
  'worker/disk-watch.ts': 1,
  'worker/idle-services.ts': 2,
  'worker/io-guard.ts': 5,
  'worker/own-scope.ts': 2,
  'worker/registry.ts': 3,
  'worker/resource-admission.ts': 1,
  'worker/resource-guard.ts': 3,
  'worker/resource-probes.ts': 12,
  'worker/scope-report.ts': 1,
  'worker/session-worker.ts': 1,
  'worker/state-sweep.ts': 5,
};

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return /\.tsx?$/.test(name) && !/\.(?:vitest\.)?test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Whether a handler records what it caught: any call in it (a log, a count, a cleanup that is the handling)
 * or a rethrow. A body of values alone -- `() => []`, `() => ({ ok: false })`, `() => { flag = true; }` -- does not. */
function records(body: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) || ts.isThrowStatement(node)) { found = true; return; }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

/** The places a failure goes nowhere: a catch clause with no statements, a `.catch(...)` handler that
 * does nothing (an empty or comment-only body, or `() => undefined`), and a `.catch(...)` or `.then(ok, ...)`
 * handler that answers a fallback value (`() => null`, `() => []`) with no log or count. */
function silentCatches(name: string, text: string): { swallows: string[]; fallbacks: string[]; answers: string[] } {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const area = name.replace(/\.tsx?$/, '');
  const swallows: string[] = [];
  const fallbacks: string[] = [];
  const answers: string[] = [];
  const say = (into: string[], node: ts.Node, what: string, end = node.getEnd()): void => {
    const span = text.slice(node.getStart(file), end);
    if (TAG.test(span)) return;
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    const fix = CANNOT_RECORD.has(name) ? 'add /* fail-open-ok: <why> */'
      : into === fallbacks ? `log and count it -- .catch(fallback('${area}', <value>)) -- or add // fallback-ok: <why>`
        : into === answers ? `a decision takes checkSync('${area}', ...) and handles unknown; otherwise log it -- catch (error) { swallowed('${area}', error); ... } -- or add /* fallback-ok: <why> */`
        : `record it -- catch (error) { swallowed('${area}', error); } or .catch(quiet('${area}')) -- or add /* fail-open-ok: <why> */`;
    into.push(`${name}:${line}  ${what}  ->  ${fix}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      say(swallows, node, text.slice(node.block.getStart(file) + 1, node.block.getEnd() - 1).trim() ? 'catch with only a comment' : 'empty catch');
    } else if (ts.isCatchClause(node) && !records(node.block)) {
      // A reason may follow on the same line, after the block ends.
      const lineEnd = text.indexOf('\n', node.getEnd());
      say(answers, node, 'catch that answers with no log, count or rethrow', lineEnd < 0 ? text.length : lineEnd);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && (node.expression.name.text === 'catch' || (node.expression.name.text === 'then' && node.arguments.length > 1))) {
      const handler = node.arguments[node.expression.name.text === 'catch' ? 0 : 1];
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) {
        const body = handler.body;
        const nothing = ts.isBlock(body) ? body.statements.length === 0 : ts.isIdentifier(body) && body.text === 'undefined';
        // A reason may follow on the same line, after the statement ends.
        const lineEnd = text.indexOf('\n', node.getEnd());
        const end = lineEnd < 0 ? text.length : lineEnd;
        if (nothing && node.expression.name.text === 'catch') say(swallows, node.expression.name, '.catch that drops the error', end);
        else if (!records(body)) say(fallbacks, node.expression.name, `.${node.expression.name.text} fallback with no log or count`, end);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { swallows, fallbacks, answers };
}

describe('swallowed failures', () => {
  const found = () => sources(SRC).map((path) => ({ name: relative(SRC, path), ...silentCatches(relative(SRC, path), readFileSync(path, 'utf8')) }));

  it('are all written down or say why not', () => {
    expect(found().flatMap((file) => file.swallows)).toEqual([]);
  });

  it('answer a fallback value only logged and counted, or say why not; the files left only go down', () => {
    const files = found();
    const over = files.flatMap((file) => (file.fallbacks.length > (FALLBACKS_LEFT[file.name] ?? 0) ? file.fallbacks : []));
    expect(over).toEqual([]);
    const counts = Object.fromEntries(files.filter((file) => file.fallbacks.length).map((file) => [file.name, file.fallbacks.length]));
    // One fixed: lower its count here (or drop the file), so it stays fixed.
    expect(counts).toEqual(FALLBACKS_LEFT);
  });

  it('answer from a catch clause only logged and counted, or say why not; the files left only go down', () => {
    const files = found();
    const over = files.flatMap((file) => (file.answers.length > (CATCHES_LEFT[file.name] ?? 0) ? file.answers : []));
    expect(over).toEqual([]);
    const counts = Object.fromEntries(files.filter((file) => file.answers.length).map((file) => [file.name, file.answers.length]));
    // One fixed: lower its count here (or drop the file), so it stays fixed.
    expect(counts).toEqual(CATCHES_LEFT);
  });

  it('takes a comment as a reason only when it is tagged', () => {
    const { swallows, fallbacks } = silentCatches('x.ts', [
      'try { a(); } catch {}',
      'try { a(); } catch { /* already gone */ }',
      'try { a(); } catch { /* fail-open-ok: already gone */ }',
      'try { a(); } catch (error) { swallowed("x", error); }',
      'p.catch(() => undefined);',
      'p.catch(() => { /* nothing */ });',
      'p.catch(() => { /* fail-open-ok: nothing to do */ });',
      'p.catch(() => undefined); // fail-open-ok: marks it handled',
      'p.catch(quiet("x"));',
      'p.catch(() => null);',
      'const script = `try { a(); } catch {}`;',
      'p.catch(() => [] as string[]);',
      'p.catch(() => false); // fallback-ok: a probe that may fail',
      'p.catch(fallback("x", []));',
      'p.catch((error) => { swallowed("x", error); return []; });',
      'p.catch((error) => { if (error.code !== "ENOENT") throw error; return ""; });',
      'p.then((v) => v.ok, () => false);',
      'p.catch(() => { failed = true; });',
    ].join('\n'));
    expect(swallows.map((line) => line.split('  ')[0])).toEqual(['x.ts:1', 'x.ts:2', 'x.ts:5', 'x.ts:6']);
    expect(fallbacks.map((line) => line.split('  ')[0])).toEqual(['x.ts:10', 'x.ts:12', 'x.ts:17', 'x.ts:18']);
  });

  it('counts a catch clause that answers without a call or a rethrow, unless tagged', () => {
    const { answers } = silentCatches('x.ts', [
      'try { a(); } catch { return false; }',
      'try { a(); } catch { failed = true; }',
      'try { a(); } catch (error) { swallowed("x", error); return false; }',
      'try { a(); } catch (error) { if (code(error) !== "ENOENT") throw error; }',
      'try { a(); } catch { return false; } // fallback-ok: a probe that may fail',
      'try { a(); } catch { /* fallback-ok: cleanup */ done = true; }',
      'try { a(); } catch { /* nothing */ }',
    ].join('\n'));
    expect(answers.map((line) => line.split('  ')[0])).toEqual(['x.ts:1', 'x.ts:2']);
  });
});
