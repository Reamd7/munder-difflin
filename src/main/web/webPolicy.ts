/**
 * Web Access IPC Policy — guards host-only / destructive Electron IPC channels
 * and filters desktop-only broadcast events when serving browser clients.
 */

export type WebInvokePolicy =
  | { action: 'allow' }
  | { action: 'deny'; error: string }
  | { action: 'mock'; value: unknown };

/** Channels that would shut down or reset the host Electron desktop install. */
const DENIED_CHANNELS = new Map<string, string>([
  ['app:confirmClose', 'Closing the host desktop app is disabled over Web Access.'],
  ['app:cancelClose', 'Host close dialog is not active in Web Access.'],
  ['app:resetAll', 'Factory reset is disabled over Web Access for safety.'],
  ['config:changeHome', 'Switching the host folder is disabled over Web Access; use the Company Switcher instead.'],
  ['floor:open', 'Opening floors via desktop IPC is routed through the Web Hub /api/companies/open endpoint.'],
  ['window:newFloor', 'Opening desktop New Floor picker is disabled over Web Access; use the top Company Switcher.'],
  ['update:simulate', 'Update simulation is disabled over Web Access.']
]);

/** Channels that rely on native OS dialogs, host clipboard, or frameless desktop chrome
 *  and should degrade cleanly without affecting the host PC. */
const MOCKED_CHANNELS = new Map<string, unknown>([
  ['window:controls', { ok: true }],
  ['appMenu:popup', { ok: false }],
  ['window:getVisibility', { hidden: false }],
  ['dialog:chooseFolder', { ok: false, error: 'browser-unsupported' }],
  ['dialog:attachFiles', { ok: false, error: 'browser-unsupported' }],
  ['hire:openFile', { ok: false, manifests: [], errors: [], error: 'browser-unsupported' }],
  ['kg:addFiles', { ok: false, added: 0, error: 'browser-unsupported' }],
  ['clipboard:saveImage', { ok: false, error: 'browser-unsupported' }],
  ['app:copyToClipboard', { ok: true }],
  ['app:readClipboard', ''],
  ['app:openExternal', { ok: true }],
  ['shell:openExternal', { ok: true }]
]);

/** Desktop-window-specific events that should never be forwarded to browsers. */
const SUPPRESSED_BROADCASTS = new Set<string>([
  'window:visibility',
  'app:closeRequested',
  'floor:pickerOpen'
]);

export function evaluateWebInvokePolicy(channel: string): WebInvokePolicy {
  const denied = DENIED_CHANNELS.get(channel);
  if (denied) return { action: 'deny', error: denied };
  if (MOCKED_CHANNELS.has(channel)) {
    return { action: 'mock', value: MOCKED_CHANNELS.get(channel) };
  }
  return { action: 'allow' };
}

export function shouldForwardBroadcastToWeb(channel: string): boolean {
  return !SUPPRESSED_BROADCASTS.has(channel);
}
