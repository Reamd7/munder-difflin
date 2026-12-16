import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { createCthBridge, type CthIpcTransport } from '../shared/cthBridge';

export * from '../shared/cthBridge';

const api = createCthBridge({
  ipc: ipcRenderer as unknown as CthIpcTransport,
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  platform: process.platform as string,
  isWeb: false
});

contextBridge.exposeInMainWorld('cth', api);
