/** Settings: everything about how this chat runs, on one screen.
 *
 * One row per thing -- provider, account, model, effort, permissions,
 * then the harness's own options, its tools, and the defaults new
 * chats start from. A row with a few values is chosen right in the row
 * (←/→ or its number); one with more opens its own list and comes back here.
 * ← in a list goes back one screen, Esc leaves Settings.
 *
 * Tab on a row makes its value the default: for this harness, or for every
 * harness. That was only reachable before by typing
 * `/settings provider <id> <key> <value>`. */

import { OWN_MODEL_IDLE_CHOICES, alwaysStartOwnModels, idleWords, ownModelIdleMinutes, setAlwaysStartOwnModels, setOwnModelIdleMinutes } from '../../platform/gateway.js';
import { quiet } from '../../runtime/lifecycle-log.js';
import { GATEWAY_LABEL, isClikCodeAgent } from '../../session/route.js';
import type Conf from 'conf';
import { vendorFacingOptions } from '../../harness/options.js';
import type { AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessPrompter, PickerOption } from '../../harness/prompter.js';
import { harnessSupportsModelSelection, localHarnessCapabilityManifest, localHarnessForCommand } from '../../runtime/lazy-bridge.js';
import { effortChoices } from '../../session/picker-rows.js';
import { nativeModelLabel } from '../../harness/accounts/model-catalog.js';
import { localModelLabel } from '../../local-models/catalog.js';
import { sessionPermissionModes, VALID_PERMISSION_MODES } from '../../session/options.js';
import { readState } from '../../session/state/read.js';
import { newConversation } from '../../commands/ai/conversations.js';
import { aiSettingsClearProvider, aiSettingsSetGlobal, aiSettingsSetProvider } from '../../commands/ai/settings.js';
import { lastPickerExit } from '../option-picker.js';
import { chooseOption } from './choose.js';
import { interactiveAccountPicker } from './account.js';
import { interactiveEffortPicker } from './effort.js';
import { interactiveEnginePicker } from './engine.js';
import { interactiveModelPicker } from './model.js';
import { interactiveHarnessOptionPicker } from './options.js';
import { interactivePermissionPicker } from './permissions.js';
import { interactiveSessionPicker } from './session.js';
import { applyToChat, settingLabel } from './setting-scope.js';
import { aiSessionCommand } from '../slash/handlers.js';
import { planModeOnChat, setAgentPlanMode } from '../../agent/plan-mode-setting.js';
import { harnessManagers, interactiveToolsPicker } from './tools.js';
import { isGatewayService } from '../../session/route.js';

/** A setting with at most this many values is chosen in its row; one with
 * more opens its own list. Four still reads as a choice beside its label. */
const INLINE_MAX_CHOICES = 4;

type DefaultKey = 'model' | 'effort' | 'permissions';

/** Tab on a row: keep this value for new chats. A row with no value (no
 * model chosen) has none to keep, so nothing is offered. */
function defaultActions(harness: AiLocalHarnessDefinition | undefined, key: DefaultKey, hasValue = true): PickerOption<string>['actions'] {
  if (!hasValue) return [];
  return [
    ...(harness ? [{ label: `Make default for ${harness.displayName}`, value: `provider:${key}` }] : []),
    ...(key === 'model' ? [] : [{ label: 'Make default for every harness', value: `global:${key}` }]),
  ];
}

export async function interactiveSettingsPicker(config: Conf, rl: HarnessPrompter, startId: string): Promise<string | undefined> {
  let id = startId;
  // Back from a sub-menu lands on the row it was opened from.
  let returnTo: string | undefined;
  for (;;) {
    const state = await readState({ transcripts: [id] });
    const session = state.sessions.find((item) => item.id === id);
    if (!session) return id;
    const harness = session.nativeHarness ? localHarnessForCommand(session.nativeHarness) : undefined;
    const account = session.accountId ? state.accounts.find((item) => item.id === session.accountId) : undefined;
    const effort = await effortChoices(state, session, harness);
    const permissions = sessionPermissionModes(session, isClikCodeAgent(session) ? undefined : harness);
    const inline = (choices: readonly { label: string; value: string }[], current: string, apply: (value: string) => Promise<void>) => (
      choices.length >= 2 && choices.length <= INLINE_MAX_CHOICES ? { inline: { choices, current, apply } } : {}
    );
    // The Gateway's chats: how long the user's own models may sit idle before their GPU is released (the account's
    // setting, on the Gateway). Unread (offline, an older Gateway): the row is left out.
    const idle = isGatewayService(session)
      ? await ownModelIdleMinutes({ config, timeoutMs: 5_000 }).then((minutes) => ({ minutes })).catch(quiet('tui/pickers/settings'))
      : undefined;
    const optionCount = harness ? vendorFacingOptions(localHarnessCapabilityManifest(harness).options, harness).length : 0;
    const setOptions = Object.keys(session.harnessOptions ?? {}).length;
    const values = (of: typeof session): Record<DefaultKey, string | undefined> => ({
      model: of.model ?? undefined, effort: of.effort || undefined, permissions: of.permissionMode ?? 'ask',
    });

    const rows: PickerOption<string>[] = [
      { label: 'Resume', detail: 'choose a conversation', value: 'resume' },
      {
        label: 'Provider', detail: harness?.displayName ?? (isClikCodeAgent(session) ? GATEWAY_LABEL : 'none chosen'), value: 'provider',
        ...(harness ? { actions: [{ label: `Use global defaults for ${harness.displayName}`, value: 'clear-provider' }] } : {}),
      },
      ...(!harness ? [
        {
          label: 'Every harness · permissions', detail: settingLabel(state.globalSettings.permissionMode), value: 'global-permissions',
          inline: {
            choices: VALID_PERMISSION_MODES.map((value) => ({ label: settingLabel(value), value })),
            current: state.globalSettings.permissionMode,
            apply: (value: string) => aiSettingsSetGlobal('permissions', value, false),
          },
        },
      ] : []),
      ...(harness && harnessSupportsModelSelection(harness) ? [{
        label: 'Model', detail: session.model ? nativeModelLabel(harness.command, session.model) ?? session.model : 'harness default', value: 'model',
        actions: defaultActions(harness, 'model', Boolean(session.model)),
      }] : []),
      // Unset until the engine picks on the first turn; the picker says which
      // it would choose.
      ...(session.route === 'clikcode-local' ? [{
        label: 'Model', detail: localModelLabel(session.model) ?? 'chosen for this machine on the first turn', value: 'model',
      }] : []),
      ...(harness ? [{ label: 'Account', detail: account?.label ?? 'automatic', value: 'account' }] : []),
      ...(effort ? [{
        label: 'Effort', detail: settingLabel(effort.current ?? ''), value: 'effort', actions: defaultActions(harness, 'effort'),
        // Default is a real choice: no level sent, the harness decides.
        ...inline([{ label: 'Default', value: 'default' }, ...effort.choices.map((value) => ({ label: settingLabel(value), value }))],
          effort.current || 'default', (value) => applyToChat(id, 'effort', value)),
      }] : []),
      ...(permissions.length ? [{
        label: 'Permissions', detail: settingLabel(session.permissionMode ?? 'ask'), value: 'permissions', actions: defaultActions(harness, 'permissions'),
        ...inline(permissions.map((value) => ({ label: settingLabel(value), value })), session.permissionMode ?? 'ask', (value) => applyToChat(id, 'permissions', value)),
      }] : []),
      // One Plan mode for every harness that has a read-only planning mode,
      // whatever the vendor calls it.
      ...(harness?.planMode ? [{
        label: 'Plan mode', detail: 'read-only: plan, change nothing', value: 'plan',
        inline: {
          choices: [{ label: 'Off', value: 'off' }, { label: 'On', value: 'on' }],
          current: session.harnessOptions?.[harness.planMode.option] === harness.planMode.value ? 'on' : 'off',
          apply: (value: string) => aiSessionCommand(id, `/settings option ${harness.planMode!.option} ${value === 'on' ? String(harness.planMode!.value === true ? 'on' : harness.planMode!.value) : 'default'}`).then(() => undefined),
        },
      }] : []),
      // Plan mode kept on the chat: ClikCode's own agent, or a vendor whose
      // plan mode is an ACP session mode (agent/plan-mode-setting.ts).
      ...(planModeOnChat(session, harness) ? [{
        label: 'Plan mode', detail: 'read-only: plan, change nothing', value: 'plan',
        inline: {
          choices: [{ label: 'Off', value: 'off' }, { label: 'On', value: 'on' }],
          current: session.planMode === true ? 'on' : 'off',
          apply: (value: string) => setAgentPlanMode(id, value === 'on'),
        },
      }] : []),
      ...(idle ? [{
        label: 'Your models turn off after', detail: `${idleWords(idle.minutes)} idle · GPU released, wakes on the next message`, value: 'model-idle',
        inline: {
          choices: OWN_MODEL_IDLE_CHOICES.map((minutes) => ({ label: minutes ? idleWords(minutes) : 'Never', value: String(minutes) })),
          current: String(idle.minutes),
          apply: (value: string) => setOwnModelIdleMinutes(Number(value), { config }).then(() => undefined),
        },
      }] : []),
      ...(idle ? [{
        label: 'Start hosted AI models without asking',
        detail: alwaysStartOwnModels(config) ? 'On · saved on this machine' : 'Off · ask before waking a sleeping model',
        value: 'own-model-start-confirmation',
        inline: {
          choices: [{ label: 'Off', value: 'off' }, { label: 'On', value: 'on' }],
          current: alwaysStartOwnModels(config) ? 'on' : 'off',
          apply: (value: string) => Promise.resolve(setAlwaysStartOwnModels(value === 'on', config)),
        },
      }] : []),
      ...(harness && optionCount ? [{ label: `${harness.displayName} options`, detail: setOptions ? `${setOptions} set` : `${optionCount} available`, value: 'options' }] : []),
      ...(harness ? [{ label: 'Tools & integrations', detail: harnessManagers(harness).map(([, manager]) => manager.label).join(', ') || 'MCP servers', value: 'tools' }] : []),
    ];

    // A row's action leaves Settings open, on that row.
    let actedOn: string | undefined;
    const selected = await chooseOption(rl, 'Settings', rows, async (row, action) => {
      actedOn = row;
      if (action === 'clear-provider' && harness) {
        await aiSettingsClearProvider(harness.command, false);
        return;
      }
      const [scope, key] = action.split(':') as ['provider' | 'global', DefaultKey];
      // As it is now: an inline row's value may have changed since the list
      // opened (it is applied before its actions run).
      const now = (await readState({ transcripts: [] })).sessions.find((item) => item.id === id);
      const value = now ? values(now)[key] : undefined;
      if (!value) return;
      if (scope === 'global') await aiSettingsSetGlobal(key, value, false);
      else if (harness) await aiSettingsSetProvider(harness.command, key, value, false);
    }, returnTo === undefined ? undefined : { startAt: returnTo });
    if (selected === undefined && actedOn !== undefined && lastPickerExit === 'choose') { returnTo = actedOn; continue; }
    if (selected === undefined) return id;
    returnTo = selected;
    if (selected === 'resume') {
      const picked = await interactiveSessionPicker(rl, id);
      if (picked) id = 'new' in picked ? await newConversation(id) : picked.id;
    } else if (selected === 'provider') id = await interactiveEnginePicker(config, rl, id) ?? id;
    else if (selected === 'account') id = await interactiveAccountPicker(rl, id) ?? id;
    else if (selected === 'model') await interactiveModelPicker(rl, id);
    else if (selected === 'effort') await interactiveEffortPicker(rl, id);
    else if (selected === 'permissions') await interactivePermissionPicker(rl, id);
    else if (selected === 'options') await interactiveHarnessOptionPicker(rl, id);
    else if (selected === 'tools' && harness) await interactiveToolsPicker(rl, id, harness);
    // Esc in a sub-list leaves Settings; ← or a choice comes back here.
    if (lastPickerExit === 'escape') return id;
  }
}
