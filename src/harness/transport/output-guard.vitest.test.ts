import { describe, expect, it } from 'vitest';
import { unguardedCommand } from './output-guard.js';

const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
const guarded = (command: string): string => `'/home/me/.clikcode/tools/output-guard/bash' --masked ${quoted(command)}`;

describe('unguardedCommand', () => {
  const commands = ['cat conf.txt', `echo 'it''s' "$HOME" \\n; printf "a\\"b" | wc -l`, 'python3 - <<\'E\'\nprint("x")\nE'];
  it('gives back the command the model asked for, as the hook wrote it and as Codex reports it run', () => {
    for (const command of commands) {
      expect(unguardedCommand(guarded(command))).toBe(command);
      expect(unguardedCommand(`/bin/bash -lc ${quoted(guarded(command))}`)).toBe(command);
      const double = `"${guarded(command).replace(/["\\$`]/g, '\\$&')}"`;
      expect(unguardedCommand(`/bin/bash -lc ${double}`)).toBe(command);
    }
  });
  it('changes nothing else', () => {
    for (const command of [...commands, 'x --masked y', "grep -- ' --masked ' src/harness/transport/output-guard.ts", `/bin/bash -lc 'ls'`]) expect(unguardedCommand(command)).toBe(command);
  });
});
