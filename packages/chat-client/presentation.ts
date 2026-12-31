/** Display rules for clients that project machine and cloud turns into their own transport. */
export { traceSummaryLine, workingIndicator } from '../vscode/src/webview/flow.js';
export { LOOK, LOOK_HEX } from '../../src/harness/protocol/look.js';
export { formatDuration, formatElapsed } from '../../src/harness/protocol/format.js';
export { orderMarks, toolUses, waitingSpinnerFrame } from '../../src/harness/protocol/activity-view.js';
export { SPIN_MS, SPIN_PHASES, shimmerCycleMs } from '../../src/harness/protocol/timings.js';
export { ENDED_SHOWN_MS, answerWriting, chatTurnStatus, decisionRow, reasoningBody, reasoningHeading, shimmerLevels, tensedLabel, thoughtRow, waitingOnCommands } from '../../src/harness/protocol/turn-flow.js';
export { groupSummary, groupSummaryText, standsAlone } from '../../src/harness/protocol/call-groups.js';
export type { GroupItem } from '../../src/harness/protocol/call-groups.js';
export { planStillNeeded, planWindow } from '../../src/tui/render/plan-window.js';
