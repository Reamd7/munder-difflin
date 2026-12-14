/**
 * IMessageChannelAdapter — Platform-aware stub.
 * iMessage requires macOS Messages.app / AppleScript; on Windows/Linux it reports
 * cleanly as unavailable (`macOS only`) without throwing.
 *
 * Zero Electron imports.
 */
import type { OutboxRow } from '../../../shared/superagent';
import type { ChannelAdapter, SendOutcome } from '../channels';

export class IMessageChannelAdapter implements ChannelAdapter {
  readonly channel = 'imessage' as const;
  readonly label = 'iMessage';
  readonly note = process.platform === 'darwin' ? 'Optional macOS Messages bridge' : 'macOS only';

  isConfigured(): boolean {
    return false;
  }

  async send(_item: OutboxRow): Promise<SendOutcome> {
    return {
      status: 'failed',
      error: process.platform === 'darwin'
        ? 'iMessage bridge is not configured'
        : 'iMessage channel is only available on macOS'
    };
  }
}
